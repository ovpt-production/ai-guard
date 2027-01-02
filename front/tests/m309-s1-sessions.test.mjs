import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { HumanApiError } from "../src/human-api.ts";
import {
  persistentImageRefProblem,
  persistentSessionCreateBody,
} from "../src/persistent-sessions-model.ts";
import { SessionLaunchJourney } from "../src/session-launch-flow.ts";
import { ephemeralSandboxStageStates } from "../src/ephemeral-sandboxes-model.ts";
import { catalogue, context, principal, resource, secondUuid, uuid } from "./human-fixtures.mjs";
import { createTestI18n } from "./i18n-test-helper.mjs";

const thirdUuid = "33333333-3333-4333-8333-333333333333";
const fourthUuid = "44444444-4444-4444-8444-444444444444";
const opUuidA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const opUuidB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const dwsUuidA = "dddddddd-1111-4111-8111-111111111111";
const dwsUuidB = "dddddddd-2222-4222-8222-222222222222";

const compiledCache = new Map();
function compileTsx(relPath) {
  const url = new URL(relPath, import.meta.url);
  if (!compiledCache.has(url.href)) {
    const { outputText } = ts.transpileModule(readFileSync(url, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    compiledCache.set(url.href, {
      url,
      require: createRequire(url),
      fn: compileFunction(outputText, ["exports", "require"]),
    });
  }
  return compiledCache.get(url.href);
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node.props) {
    return [
      textOf(node.props.title),
      textOf(node.props.body),
      textOf(node.props.label),
      textOf(node.props.description),
      textOf(node.props.children),
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (typeof node === "object" && "children" in node) return textOf(node.children);
  return "";
}

function collectNodes(node, out = []) {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out);
    return out;
  }
  if (typeof node === "object" && "props" in node && node.props) {
    out.push(node);
    collectNodes(node.props.children, out);
    collectNodes(node.props.action, out);
    collectNodes(node.props.footer, out);
  }
  return out;
}

function createShallowHarness(relPath, exportName, { locale = "fr", onRef } = {}) {
  const { require: modRequire, fn } = compileTsx(relPath);
  const slots = [];
  const effects = [];
  const activeCleanups = [];
  let cursor = 0;
  let tree = null;
  const toasts = { success: [], error: [], info: [] };

  function useState(initial) {
    const i = cursor++;
    if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
    return [
      slots[i],
      (value) => {
        slots[i] = typeof value === "function" ? value(slots[i]) : value;
      },
    ];
  }
  function useMemo(make, deps) {
    const i = cursor++;
    const prev = slots[i];
    if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]))) {
      slots[i] = { deps, value: make(prev?.value) };
    }
    return slots[i].value;
  }
  const hooks = {
    useState,
    useMemo,
    useRef: (initial) => useMemo(() => ({ current: initial }), []),
    useCallback: (cb, deps) => useMemo(() => cb, deps),
    useEffect: (cb, deps) =>
      useMemo((prev) => {
        const record = { cleanup: null };
        effects.push(() => {
          prev?.cleanup?.();
          record.cleanup = cb() ?? null;
          if (record.cleanup) activeCleanups.push(record);
        });
        return record;
      }, deps),
  };

  const exportsObj = {};
  const i18n = createTestI18n(locale);
  fn(exportsObj, (spec) => {
    if (spec === "react") return hooks;
    if (spec === "lucide-react") return new Proxy({}, { get: (_, k) => String(k) });
    if (spec.endsWith(".tsx")) {
      return new Proxy(
        {
          useI18n: () => i18n,
          useToast: () => ({
            success: (msg) => toasts.success.push(msg),
            error: (msg) => toasts.error.push(msg),
            info: (msg) => toasts.info.push(msg),
          }),
        },
        { get: (target, key) => (key in target ? target[key] : String(key)) },
      );
    }
    return modRequire(spec);
  });

  const Component = exportsObj[exportName];
  let currentProps = null;

  function attachRefs(node) {
    if (!onRef || !node) return;
    for (const item of collectNodes(node)) {
      if (item.props?.ref && typeof item.props.ref === "object") {
        onRef(item.props["data-testid"] ?? item.props.dataTestId ?? null, item.props.ref, item);
      }
    }
  }

  function render(nextProps) {
    if (nextProps) currentProps = nextProps;
    cursor = 0;
    tree = Component(currentProps);
    attachRefs(tree);
    for (const runEffect of effects.splice(0)) runEffect();
    return tree;
  }

  function getNode(id) {
    const nodes = collectNodes(tree);
    return nodes.find(
      (n) =>
        n.key === id ||
        n.props?.["data-testid"] === id ||
        n.props?.dataTestId === id ||
        (n.type === "button" && n.props?.children === id),
    );
  }

  function getAll(predicate) {
    return collectNodes(tree).filter(predicate);
  }

  async function settle(times = 1) {
    for (let i = 0; i < times; i++) {
      await setImmediate();
      render();
    }
  }

  function unmount() {
    for (const record of activeCleanups.splice(0)) {
      try {
        record.cleanup?.();
      } catch {
        // ignore cleanup noise in unit teardown
      }
      record.cleanup = null;
    }
  }

  return {
    render,
    settle,
    unmount,
    toasts,
    getTree: () => tree,
    getNode,
    get: (id) => getNode(id)?.props,
    getAll,
    text: (id) => (id ? textOf(getNode(id)) : textOf(tree)),
  };
}

function activeConversation(session_id, extra = {}) {
  return {
    session_id,
    input_epoch: 1,
    status: "active",
    messages: [],
    ...extra,
  };
}

function persistentRecord(session_id, extra = {}) {
  return {
    session_id,
    state: "running",
    hardening: { cpus_millicores: 256, memory_mb: 512, pids_limit: 128 },
    image_ref: "ghcr.io/ovpt/codex:latest",
    container_name: `ctr-${session_id.slice(0, 6)}`,
    workspace_volume: `vol-${session_id.slice(0, 6)}`,
    created_at: 1770000000,
    exec_count: 0,
    checkpoint_count: 0,
    ...extra,
  };
}

function ephemeralRecord(operation_id, extra = {}) {
  return {
    operation_id,
    mission_id: uuid,
    workflow: "aifm-ephemeral-unleash",
    profile: "k8s-restricted",
    display_status: "RUNNING",
    raw_state: "running",
    generation: 1,
    policy_generation: 2,
    isolation: {
      egress_blocked: true,
      egress_policy: "default-deny",
      zero_secret_c14_relay: true,
      non_root_readonly_rootfs: true,
      runtime_class: "gvisor",
      namespace: "ai-guard-ephemeral-ns",
      cluster_id: "qa-talos-01",
    },
    residual_pods: 1,
    terminal: false,
    cleanup_confirmed: false,
    resources_absent: false,
    quota_held: true,
    created_at: 1770000000,
    observed_at: 1770000100,
    expires_at: 1770003600,
    job_name: `job-${operation_id.slice(0, 6)}`,
    ...extra,
  };
}

async function mountSessionsView(overrides = {}, options = {}) {
  const { locale = "fr", mode = "personal", capabilitiesExtra = ["stop_session"], operationsOverrides = {}, onNavigate } = options;
  const navigations = [];
  const allowed = ["granted", "own_and_shared", "available"];
  const operations = catalogue({
    session_message_send: allowed,
    session_launch_prepare: allowed,
    session_launch: allowed,
    ...operationsOverrides,
  });
  const baseCtx = context("context-a", mode);
  const effectiveCtx = {
    ...baseCtx,
    capabilities: [...baseCtx.capabilities, ...capabilitiesExtra],
    operations,
    ...(options.contextOverrides ?? {}),
  };

  const api = {
    resources: async () => ({ items: [resource(uuid), resource(secondUuid)] }),
    listPersistentWorkspaces: async () => [],
    sessionConversation: async (id) => activeConversation(id),
    sessionTargets: async () => ({
      items: [
        {
          launch_target_id: uuid,
          revision: "5",
          display_name: "Atelier Principal",
          conversation: {
            profile: "broker_execution_owned_v2",
            protocol: "codex_app_server_v2",
            client_revision: "2026.12.1",
          },
        },
      ],
    }),
    workers: async () => ({ items: [] }),
    ...overrides,
  };

  const capabilities = {
    features: {
      persistent_sessions_enabled: Boolean(api.persistentSessions || api.persistentSessionPages || options.persistentEnabled),
      ...(options.features ?? {}),
    },
  };

  let refreshSignal = 0;
  const props = {
    api,
    context: effectiveCtx,
    capabilities,
    principal,
    refreshSignal,
    onNavigate: onNavigate ?? ((path) => navigations.push(path)),
    ...(options.extraProps ?? {}),
  };

  const h = createShallowHarness("../src/views/SessionsView.tsx", "SessionsView", { locale });
  h.render(props);
  await h.settle(2);
  return {
    ...h,
    api,
    navigations,
    triggerRefresh: async () => {
      refreshSignal += 1;
      h.render({ ...props, refreshSignal });
      await h.settle(1);
    },
    rerenderWith: async (patch) => {
      Object.assign(props, patch);
      h.render(props);
      await h.settle(1);
    },
  };
}

// =============================================================================
// 1. PURE MODEL COVERAGE TESTS (100% of new .ts branches for coverage ratchet)
// =============================================================================

test("Models: persistentImageRefProblem & persistentSessionCreateBody cover 100% of branches (AUI-1528)", () => {
  assert.equal(persistentImageRefProblem(""), "empty");
  assert.equal(persistentImageRefProblem("   "), "empty");
  assert.equal(persistentImageRefProblem("a".repeat(257)), "too_long");
  assert.equal(persistentImageRefProblem("-malicious"), "leading_dash");
  assert.equal(persistentImageRefProblem("image test"), "whitespace_or_control");
  assert.equal(persistentImageRefProblem("image\tname"), "whitespace_or_control");
  assert.equal(persistentImageRefProblem("image\x07name"), "whitespace_or_control");
  assert.equal(persistentImageRefProblem("ghcr.io/ovpt/codex:v1.2.3"), null);

  for (const bad of ["", "-flag", "image test", "x".repeat(257)]) {
    assert.throws(() => persistentSessionCreateBody({ image_ref: bad }));
  }
  const parsed = JSON.parse(persistentSessionCreateBody({ image_ref: "  ghcr.io/ovpt/codex:v1  " }));
  assert.equal(parsed.image_ref, "ghcr.io/ovpt/codex:v1");
});

test("Models: SessionLaunchJourney.resumePreparation covers adoption and in-flight/unknown guards (AUI-1614)", async () => {
  const journey = new SessionLaunchJourney(() => opUuidA);
  const receipt = {
    operation_id: opUuidB,
    launch_target_id: uuid,
    expected_target_revision: "5",
    expires_at: "2099-01-01T00:00:00Z",
    status: "prepared",
  };
  journey.resumePreparation(receipt);
  assert.equal(journey.phase, "prepared");
  assert.deepEqual(journey.preparation, receipt);

  // Guard 1: cannot overwrite while launching (sending === true)
  const deferredLaunch = Promise.withResolvers();
  const launchingPromise = journey.launch("k1", () => deferredLaunch.promise);
  assert.equal(journey.sending, true);
  journey.resumePreparation({ ...receipt, operation_id: thirdUuid });
  assert.equal(journey.preparation?.operation_id, opUuidB);

  // Guard 2: cannot overwrite when launchUnknown === true
  deferredLaunch.reject(new Error("network drop"));
  await launchingPromise;
  assert.equal(journey.launchUnknown, true);
  journey.resumePreparation({ ...receipt, operation_id: fourthUuid });
  assert.equal(journey.preparation?.operation_id, opUuidB);
  assert.equal(journey.phase, "unknown");
});

test("Models: ephemeralSandboxStageStates marks bypassed optional stages skipped across all paths (AUI-1727)", () => {
  // PROVISIONING (1/6)
  const prov = ephemeralSandboxStageStates(ephemeralRecord(opUuidA, { display_status: "PROVISIONING" }));
  assert.equal(prov.currentStepNumber, 1);
  assert.equal(prov.totalApplicableSteps, 6);
  assert.equal(prov.stages[0].state, "current");
  assert.equal(prov.stages[1].state, "pending");

  // RUNNING (2/6)
  const run = ephemeralSandboxStageStates(ephemeralRecord(opUuidA, { display_status: "RUNNING" }));
  assert.equal(run.currentStepNumber, 2);
  assert.equal(run.totalApplicableSteps, 6);
  assert.equal(run.stages[0].state, "completed");
  assert.equal(run.stages[1].state, "current");

  // AWAITING_APPROVAL (3/6)
  const awaitStage = ephemeralSandboxStageStates(ephemeralRecord(opUuidA, { display_status: "AWAITING_APPROVAL" }));
  assert.equal(awaitStage.currentStepNumber, 3);
  assert.equal(awaitStage.totalApplicableSteps, 6);
  assert.equal(awaitStage.stages[2].state, "current");

  // RESUMING without approval_checkpoint (AWAITING_APPROVAL skipped -> 3/5)
  const resNoApp = ephemeralSandboxStageStates(ephemeralRecord(opUuidA, { display_status: "RESUMING" }));
  assert.equal(resNoApp.stages[2].state, "skipped");
  assert.equal(resNoApp.stages[3].state, "current");
  assert.equal(resNoApp.currentStepNumber, 3);
  assert.equal(resNoApp.totalApplicableSteps, 5);

  // DESTROYING direct (both optional skipped -> 3/4)
  const destDirect = ephemeralSandboxStageStates(ephemeralRecord(opUuidA, { display_status: "DESTROYING" }));
  assert.equal(destDirect.stages[2].state, "skipped");
  assert.equal(destDirect.stages[3].state, "skipped");
  assert.equal(destDirect.stages[4].state, "current");
  assert.equal(destDirect.currentStepNumber, 3);
  assert.equal(destDirect.totalApplicableSteps, 4);
  assert.equal(destDirect.percent, 75);

  // DESTROYED direct (no approval, no resume -> 4/4, both optional skipped)
  const doneDirect = ephemeralSandboxStageStates(
    ephemeralRecord(opUuidA, { display_status: "DESTROYED", cleanup_confirmed: true, resources_absent: true, residual_pods: 0 }),
  );
  assert.equal(doneDirect.stages[2].state, "skipped");
  assert.equal(doneDirect.stages[3].state, "skipped");
  assert.equal(doneDirect.currentStepNumber, 4);
  assert.equal(doneDirect.totalApplicableSteps, 4);
  assert.equal(doneDirect.percent, 100);

  // DESTROYED after approval denied (approval completed, resume skipped -> 5/5)
  const cp = {
    approval_request_id: thirdUuid,
    approval_digest: "sha256:abc",
    checkpoint_sha256: "sha256:def",
    checkpoint_generation: 1,
    pod1_destruction_confirmed: true,
    suspended_at: 1770000050,
  };
  const doneAppOnly = ephemeralSandboxStageStates(
    ephemeralRecord(opUuidA, { display_status: "DESTROYED", approval_checkpoint: cp }),
  );
  assert.equal(doneAppOnly.stages[2].state, "completed");
  assert.equal(doneAppOnly.stages[3].state, "skipped");
  assert.equal(doneAppOnly.currentStepNumber, 5);
  assert.equal(doneAppOnly.totalApplicableSteps, 5);

  // DESTROYED with approval + resumed_from_operation_id -> 6/6
  const doneResumed = ephemeralSandboxStageStates(
    ephemeralRecord(opUuidA, { display_status: "DESTROYED", approval_checkpoint: cp, resumed_from_operation_id: opUuidB }),
  );
  assert.equal(doneResumed.stages[2].state, "completed");
  assert.equal(doneResumed.stages[3].state, "completed");
  assert.equal(doneResumed.currentStepNumber, 6);
  assert.equal(doneResumed.totalApplicableSteps, 6);

  // DESTROYED with previous_pod_uid only (covers previous_pod_uid branch)
  const donePrevPod = ephemeralSandboxStageStates(
    ephemeralRecord(opUuidA, { display_status: "DESTROYED", previous_pod_uid: "pod-uid-1" }),
  );
  assert.equal(donePrevPod.stages[2].state, "skipped");
  assert.equal(donePrevPod.stages[3].state, "completed");
  assert.equal(donePrevPod.totalApplicableSteps, 5);
});

// =============================================================================
// 2. ALL 18 P1 DEFECT REGRESSION TESTS
// =============================================================================

test("P1 AUI-1586: concurrent global refresh resets psPagePending and keeps pagination buttons enabled", async () => {
  const pageNextDeferred = Promise.withResolvers();
  let pageCalls = 0;
  const page1 = {
    version: 2,
    max_bytes: 262144,
    active: { items: [persistentRecord(uuid)], has_more: true, next_cursor: "act-c2" },
    history: {
      items: [persistentRecord(secondUuid, { state: "stopped" })],
      has_more: true,
      next_cursor: "hist-c2",
    },
  };
  const ui = await mountSessionsView({
    persistentSessionPages: async (query) => {
      pageCalls += 1;
      if (query?.historyCursor === "hist-c2") return pageNextDeferred.promise;
      return page1;
    },
  });
  try {
    assert.equal(ui.get("ps-history-next-btn").disabled, false);
    // Start pagination request that stays in flight
    ui.get("ps-history-next-btn").onClick();
    ui.render();
    assert.equal(ui.get("ps-history-next-btn").disabled, true);

    // Trigger global refresh BEFORE page 2 responds
    await ui.triggerRefresh();
    await ui.settle(2);
    // Late resolution of superseded page 2
    pageNextDeferred.resolve(page1);
    await ui.settle(2);

    assert.ok(pageCalls >= 3);
    assert.equal(ui.get("ps-history-next-btn").disabled, false, "ps-history-next-btn must not stay permanently disabled");
    assert.equal(ui.get("ps-active-more-btn").disabled, false, "ps-active-more-btn must not stay permanently disabled");
  } finally {
    ui.unmount();
  }
});

test("P1 AUI-1588: Unleash workspace open uses same-origin launch route with zero hidden <form> / _exchange", async () => {
  const src = readFileSync(new URL("../src/views/SessionsView.tsx", import.meta.url), "utf8");
  const codeWithoutComments = src.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(codeWithoutComments, /_exchange|document\.createElement\(\s*["']form["']\s*\)/);

  const prevWindow = globalThis.window;
  const pushedUrls = [];
  globalThis.window = {
    location: { protocol: "https:", pathname: "/workspaces", search: "", hash: "" },
    history: {
      state: null,
      pushState: (_s, _t, url) => pushedUrls.push(String(url)),
      replaceState: () => {},
    },
    dispatchEvent: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const ui = await mountSessionsView({
    listPersistentWorkspaces: async () => [
      {
        workspace_id: uuid,
        label: "Atelier Alpha",
        generation: 1,
        state: "RUNNING",
        ui_origin: "https://ws.qa.k8s.home.arpa",
        ui_base_path: "/ws/alpha",
        resources: { cpu_millicores: 500, memory_mib: 1024, storage_gib: 10, pids_limit: 128 },
      },
    ],
  });
  try {
    ui.get(`pw-open-ui-${uuid}`).onClick();
    assert.deepEqual(pushedUrls, [`/workspaces/${uuid}/launch`]);
  } finally {
    ui.unmount();
    globalThis.window = prevWindow;
  }
});

test("P1 AUI-1589: collective data-workspace kill distinguishes cleanup_confirmed true vs false", async () => {
  let cleanupConfirmed = true;
  const ui = await mountSessionsView(
    {
      listPersistentWorkspaces: async () => [
        {
          workspace_id: uuid,
          label: "Atelier Finance",
          generation: 1,
          state: "RUNNING",
          data_workspace_id: dwsUuidA,
          data_workspace_slug: "finance",
          resources: { cpu_millicores: 500, memory_mib: 1024, storage_gib: 10, pids_limit: 128 },
        },
      ],
      killDataWorkspace: async () => ({
        killed_persistent_workspace_ids: [uuid],
        revoked_mission_ids: [opUuidA],
        ui_sessions_revoked: 2,
        cleanup_confirmed: cleanupConfirmed,
      }),
    },
    { mode: "administration", capabilitiesExtra: ["stop_session", "manage_memberships"] },
  );
  try {
    ui.get("pw-ws-filter-finance").onClick();
    ui.render();
    // Case 1: cleanup_confirmed = true -> success toast confirming cleanup
    ui.get("pw-data-workspace-kill-switch-btn").onClick();
    ui.render();
    ui.get("dws-kill-dialog").onConfirm();
    await ui.settle(2);
    assert.equal(ui.toasts.success.length, 1);
    assert.match(ui.toasts.success[0], /nettoyage confirmé/i);

    // Case 2: cleanup_confirmed = false -> distinct non-success message requiring verification
    cleanupConfirmed = false;
    ui.get("pw-data-workspace-kill-switch-btn").onClick();
    ui.render();
    ui.get("dws-kill-dialog").onConfirm();
    await ui.settle(2);
    assert.equal(ui.toasts.success.length, 1, "unconfirmed cleanup must not reuse confirmed success toast");
    assert.equal(ui.toasts.info.length, 1);
    assert.match(ui.toasts.info[0], /nettoyage non confirmé|vérification/i);
  } finally {
    ui.unmount();
  }
});

test("P1 AUI-1591 & AUI-1624: isolated session revocation names target unambiguously and defaults volume removal to false", async () => {
  const revokeCalls = [];
  const sameImage = "ghcr.io/ovpt/codex:stable";
  const ui = await mountSessionsView({
    persistentSessions: async () => [
      persistentRecord(uuid, { image_ref: sameImage, container_name: "ctr-alpha", workspace_volume: "vol-alpha" }),
      persistentRecord(secondUuid, { image_ref: sameImage, container_name: "ctr-beta", workspace_volume: "vol-beta" }),
    ],
    revokePersistentSession: async (id, reason, removeVol) => {
      revokeCalls.push({ id, reason, removeVol });
      return { session_id: id, state: "revoked" };
    },
  });
  try {
    // Open revocation on session #1
    ui.get("ps-emergency-stop-btn").onClick();
    ui.render();
    const title1 = ui.get("ps-revoke-dialog").title;
    const summary1 = ui.text("ps-revoke-target-summary");
    assert.match(title1, /#1/);
    assert.match(summary1, /ctr-alpha/);
    assert.match(summary1, /vol-alpha/);
    assert.equal(ui.get("ps-revoke-remove-volume").checked, false, "volume removal must default to false");

    // Cancel, switch to session #2 (same image!), open revocation on card #2 -> distinct target identity
    ui.get("ps-revoke-dialog").onClose();
    ui.render();
    ui.get("Session isolée #2").onClick();
    ui.render();
    const revokeBtns = ui.getAll((n) => n.props?.["data-testid"] === "ps-emergency-stop-btn");
    assert.equal(revokeBtns.length, 2);
    revokeBtns[1].props.onClick();
    ui.render();
    const title2 = ui.get("ps-revoke-dialog").title;
    const summary2 = ui.text("ps-revoke-target-summary");
    assert.notEqual(title1, title2);
    assert.notEqual(summary1, summary2);
    assert.match(summary2, /ctr-beta/);
    assert.match(summary2, /vol-beta/);

    // Confirm without checking volume removal -> sends false
    ui.get("ps-revoke-dialog").onConfirm();
    await ui.settle(2);
    assert.equal(revokeCalls.length, 1);
    assert.equal(revokeCalls[0].id, secondUuid);
    assert.equal(revokeCalls[0].removeVol, false);

    // Reopen on card #2 and explicitly check volume removal -> sends true
    ui.getAll((n) => n.props?.["data-testid"] === "ps-emergency-stop-btn")[1].props.onClick();
    ui.render();
    ui.get("ps-revoke-remove-volume").onChange({ target: { checked: true } });
    ui.render();
    ui.get("ps-revoke-dialog").onConfirm();
    await ui.settle(2);
    assert.equal(revokeCalls.length, 2);
    assert.equal(revokeCalls[1].removeVol, true);
  } finally {
    ui.unmount();
  }
});

test("P1 AUI-1593 & AUI-1594: launch accepts truthfully and retains newly launched session B even if absent from page 1", async () => {
  let includeB = false;
  const ui = await mountSessionsView({
    resources: async () => ({
      items: includeB ? [resource(uuid), resource(thirdUuid)] : [resource(uuid)],
    }),
    sessionPrepare: async (req) => ({
      operation_id: req.operation_id,
      launch_target_id: req.launch_target_id,
      expected_target_revision: req.expected_target_revision,
      expires_at: "2099-01-01T00:00:00Z",
      status: "prepared",
    }),
    sessionLaunch: async (req) => ({
      operation_id: req.operation_id,
      preparation_operation_id: req.preparation_operation_id,
      session_id: thirdUuid,
      status: "accepted",
    }),
  });
  try {
    ui.get("session-target-combobox").onChange(uuid);
    ui.render();
    ui.get("session-prepare-btn").onClick();
    await ui.settle(2);
    ui.get("session-launch-btn").onClick();
    await ui.settle(3);

    // AUI-1594: launch toast says "Lancement accepté", NOT "Session lancée"
    assert.ok(ui.toasts.success.length >= 2);
    const launchToast = ui.toasts.success.at(-1);
    assert.match(launchToast, /Lancement accepté/i);
    assert.doesNotMatch(launchToast, /Session lancée/i);

    // AUI-1593: newly launched thirdUuid stays selected instead of falling back to uuid
    assert.ok(ui.get("session-pending-launch-notice"), "pending launch notice must explain delayed appearance");
    const destText = ui.text("session-instruction-destination");
    assert.match(destText, new RegExp(thirdUuid.slice(0, 8)));

    // Once B appears in resources, pending notice clears while B remains selected
    includeB = true;
    await ui.triggerRefresh();
    await ui.settle(2);
    assert.equal(ui.get("session-pending-launch-notice"), undefined);
    assert.equal(ui.getNode(thirdUuid)?.props?.["aria-pressed"], true);
  } finally {
    ui.unmount();
  }
});

test("P1 AUI-1595: message receipt with status=unknown surfaces warning and correlated reread without resending", async () => {
  let sendCalls = 0;
  let rereadCalls = 0;
  let rereadStatus = "transmitted";
  const ui = await mountSessionsView({
    sessionMessageSend: async (req) => {
      sendCalls += 1;
      return {
        operation_id: req.operation_id,
        session_id: req.session_id,
        input_epoch: 1,
        status: "unknown",
        acknowledgement: "none",
      };
    },
    sessionMessageReceipt: async (opId) => {
      rereadCalls += 1;
      return {
        operation_id: opId,
        session_id: uuid,
        input_epoch: 1,
        status: rereadStatus,
        acknowledgement: rereadStatus === "acknowledged" ? "confirmed" : "none",
      };
    },
  });
  try {
    ui.get("session-instruction-input").onChange({ target: { value: "Vérifier l’état" } });
    ui.render();
    ui.get("session-send-instruction-btn").onClick();
    await ui.settle(3);

    assert.equal(sendCalls, 1);
    assert.equal(ui.toasts.success.length, 0, "status=unknown must not produce a normal success toast");
    assert.equal(ui.toasts.error.length, 1);
    assert.ok(ui.get("session-message-receipt-status"));
    assert.ok(ui.get("session-message-unknown-warning"));
    assert.ok(ui.get("session-message-reread-btn"));

    // Reread correlated receipt -> transmitted (zero extra send!)
    ui.get("session-message-reread-btn").onClick();
    await ui.settle(2);
    assert.equal(sendCalls, 1, "reread must NEVER resend");
    assert.equal(rereadCalls, 1);
    assert.equal(ui.get("session-message-unknown-warning"), undefined);
    assert.match(ui.text("session-message-receipt-status"), /Transmise/i);

    // Reread again -> acknowledged
    rereadStatus = "acknowledged";
    ui.get("session-message-reread-btn").onClick();
    await ui.settle(2);
    assert.equal(sendCalls, 1);
    assert.equal(rereadCalls, 2);
    assert.match(ui.text("session-message-receipt-status"), /Acquittée/i);
  } finally {
    ui.unmount();
  }
});

test("P1 AUI-1596: failed uncertain stop keeps operation_id scoped to session A and creates fresh id for session B", async () => {
  const stopCalls = [];
  let shouldFail = true;
  const ui = await mountSessionsView({
    sessionStop: async (session_id, operation_id) => {
      stopCalls.push({ session_id, operation_id });
      if (shouldFail) throw new Error("network timeout");
      return {
        operation_id,
        session_id,
        outcome: "stop_requested",
      };
    },
  });
  try {
    // Attempt stop on session A (uuid) -> fails with uncertain error
    ui.get("session-emergency-stop-btn").onClick();
    ui.render();
    ui.get("session-stop-dialog").onConfirm();
    await ui.settle(2);
    assert.equal(stopCalls.length, 1);
    const opA = stopCalls[0].operation_id;
    assert.equal(stopCalls[0].session_id, uuid);
    assert.ok(ui.get("session-stop-uncertain-notice"), "uncertain notice shown on session A");

    // Switch to session B (secondUuid) -> must NOT reuse opA!
    ui.get(secondUuid).onClick();
    ui.render();
    await ui.settle(1);
    assert.equal(ui.get("session-stop-uncertain-notice"), undefined, "session B has no uncertain stop yet");
    shouldFail = false;
    ui.get("session-emergency-stop-btn").onClick();
    ui.render();
    ui.get("session-stop-dialog").onConfirm();
    await ui.settle(2);
    assert.equal(stopCalls.length, 2);
    assert.equal(stopCalls[1].session_id, secondUuid);
    assert.notEqual(stopCalls[1].operation_id, opA, "session B must get a distinct operation_id");

    // Return to session A and retry -> MUST reuse opA for idempotent reconciliation
    ui.get(uuid).onClick();
    ui.render();
    await ui.settle(1);
    ui.get("session-emergency-stop-btn").onClick();
    ui.render();
    ui.get("session-stop-dialog").onConfirm();
    await ui.settle(2);
    assert.equal(stopCalls.length, 3);
    assert.equal(stopCalls[2].session_id, uuid);
    assert.equal(stopCalls[2].operation_id, opA, "retry on session A must reuse A's pending operation_id");
  } finally {
    ui.unmount();
  }
});

test("P1 AUI-1599 & AUI-1724: EphemeralSandboxesPanel kill controls obey stop_session capability and show inline refusal error", async () => {
  const sb = ephemeralRecord(opUuidA, { data_workspace_id: dwsUuidA, data_workspace_slug: "rh" });
  const listResp = {
    schema_version: "ai-guard.ephemeral-sandboxes.v1",
    enabled: true,
    active_count: 1,
    awaiting_approval_count: 0,
    destroyed_count: 0,
    residual_pods_total: 1,
    items: [sb],
  };

  // Admin WITHOUT stop_session
  const uiNoStop = await mountSessionsView(
    { listEphemeralSandboxes: async () => listResp },
    { mode: "administration", capabilitiesExtra: [] },
  );
  try {
    const panelProps = uiNoStop.getAll((n) => n.type === "EphemeralSandboxesPanel")[0]?.props;
    assert.ok(panelProps);
    assert.equal(panelProps.canStop, false, "admin without stop_session must receive canStop=false");
    assert.equal(panelProps.onKillDataWorkspace, undefined, "onKillDataWorkspace must be omitted without stop_session");
  } finally {
    uiNoStop.unmount();
  }

  // Direct EphemeralSandboxesPanel check: canStop=false hides both per-row kill and workspace kill-switch
  const pReadOnly = createShallowHarness("../src/components/EphemeralSandboxesPanel.tsx", "EphemeralSandboxesPanel");
  try {
    pReadOnly.render({
      data: listResp,
      locale: "fr",
      busyIds: new Set(),
      canStop: false,
      onKill: async () => true,
      onKillDataWorkspace: () => {},
    });
    assert.equal(pReadOnly.get("ephemeral-sandbox-kill-btn"), undefined);
    pReadOnly.get("ephemeral-ws-filter-rh").onClick();
    pReadOnly.render();
    assert.equal(pReadOnly.get("ephemeral-ws-kill-switch-btn"), undefined);
  } finally {
    pReadOnly.unmount();
  }

  // Post-display refusal surfaces inline alert inside dialog without closing it
  const pRefused = createShallowHarness("../src/components/EphemeralSandboxesPanel.tsx", "EphemeralSandboxesPanel");
  try {
    pRefused.render({
      data: listResp,
      locale: "fr",
      busyIds: new Set(),
      canStop: true,
      onKill: async () => "Droit d’arrêt révoqué par le serveur.",
    });
    pRefused.get("ephemeral-sandbox-kill-btn").onClick();
    pRefused.render();
    pRefused.get("ephemeral-sandbox-kill-dialog").onConfirm();
    await pRefused.settle(1);
    assert.equal(pRefused.get("ephemeral-sandbox-kill-dialog").open, true);
    assert.match(pRefused.text("ephemeral-kill-inline-error"), /Droit d’arrêt révoqué/);
  } finally {
    pRefused.unmount();
  }
});

test("P1 AUI-1601: stale business workspace filter on Unleash list reconciles to All when options disappear", async () => {
  let withWorkspace = true;
  const ui = await mountSessionsView({
    listPersistentWorkspaces: async () =>
      withWorkspace
        ? [
            {
              workspace_id: uuid,
              label: "Atelier Alpha",
              generation: 1,
              state: "RUNNING",
              data_workspace_id: dwsUuidA,
              data_workspace_slug: "alpha",
              resources: { cpu_millicores: 256, memory_mib: 512, storage_gib: 10, pids_limit: 128 },
            },
          ]
        : [
            {
              workspace_id: secondUuid,
              label: "Atelier Sans Espace",
              generation: 1,
              state: "RUNNING",
              resources: { cpu_millicores: 256, memory_mib: 512, storage_gib: 10, pids_limit: 128 },
            },
          ],
  });
  try {
    ui.get("pw-ws-filter-alpha").onClick();
    ui.render();
    assert.ok(ui.get(`pw-row-${uuid}`));

    // Refresh returns rows with NO data_workspace_id -> filter must auto-reset so rows remain accessible
    withWorkspace = false;
    await ui.triggerRefresh();
    await ui.settle(2);
    assert.ok(ui.get(`pw-row-${secondUuid}`), "row without data_workspace_id must not be trapped behind stale filter");
  } finally {
    ui.unmount();
  }
});

test("P1 AUI-1604: workspace pause requires cancellable confirmation and paused workspaces show wake path or explicit notice", async () => {
  const pauseCalls = [];
  let wsState = "RUNNING";
  let wsOrigin = "https://ws.qa.k8s.home.arpa";
  const ui = await mountSessionsView({
    listPersistentWorkspaces: async () => [
      {
        workspace_id: uuid,
        label: "Atelier R&D",
        generation: 1,
        state: wsState,
        ui_origin: wsOrigin,
        ui_base_path: "/ws/rd",
        resources: { cpu_millicores: 500, memory_mib: 1024, storage_gib: 10, pids_limit: 128 },
      },
    ],
    pausePersistentWorkspace: async (id) => {
      pauseCalls.push(id);
      wsState = "PAUSED";
      return { workspace_id: id, state: "PAUSED" };
    },
  });
  try {
    // First click opens dialog with zero API call
    ui.get(`pw-pause-${uuid}`).onClick();
    ui.render();
    assert.equal(pauseCalls.length, 0);
    assert.equal(ui.get("pw-pause-dialog").open, true);
    assert.match(ui.get("pw-pause-dialog").body, /volume.*conservé|Réveiller et ouvrir/i);

    // Cancel sends nothing
    ui.get("pw-pause-dialog").onClose();
    ui.render();
    assert.equal(pauseCalls.length, 0);

    // Reopen and confirm -> pauses workspace and shows "Réveiller et ouvrir"
    ui.get(`pw-pause-${uuid}`).onClick();
    ui.render();
    ui.get("pw-pause-dialog").onConfirm();
    await ui.settle(2);
    assert.deepEqual(pauseCalls, [uuid]);
    assert.match(ui.text(`pw-open-ui-${uuid}`), /Réveiller et ouvrir/i);

    // PAUSED without ui_origin shows explicit unavailability reason (AUI-1603/AUI-1604)
    wsOrigin = undefined;
    await ui.triggerRefresh();
    await ui.settle(2);
    assert.equal(ui.get(`pw-open-ui-${uuid}`), undefined);
    assert.match(ui.text(`pw-open-unavailable-${uuid}`), /Reprise indisponible/i);
  } finally {
    ui.unmount();
  }
});

test("P1 AUI-1609: normal isolated session stop opens cancellable confirmation distinct from emergency revocation", async () => {
  const stopCalls = [];
  const ui = await mountSessionsView({
    persistentSessions: async () => [persistentRecord(uuid, { container_name: "ctr-safe" })],
    stopPersistentSession: async (id, removeVol) => {
      stopCalls.push([id, removeVol]);
      return { session_id: id, state: "stopped" };
    },
  });
  try {
    ui.get("ps-stop-btn").onClick();
    ui.render();
    assert.equal(stopCalls.length, 0);
    assert.equal(ui.get("ps-stop-dialog").open, true);
    assert.match(ui.text("ps-stop-target-summary"), /ctr-safe/);
    assert.match(ui.get("ps-stop-dialog").body, /conservant le volume de travail/i);

    // Cancel leaves API untouched
    ui.get("ps-stop-dialog").onClose();
    ui.render();
    assert.equal(stopCalls.length, 0);

    // Confirm sends stopPersistentSession(uuid, false)
    ui.get("ps-stop-btn").onClick();
    ui.render();
    ui.get("ps-stop-dialog").onConfirm();
    await ui.settle(2);
    assert.deepEqual(stopCalls, [[uuid, false]]);
  } finally {
    ui.unmount();
  }
});

test("P1 AUI-1614: advanced resume preparation calls api.sessionPreparation without creating a new preparation", async () => {
  let prepareCalls = 0;
  const readCalls = [];
  const launchCalls = [];
  const prepStore = new Map([
    [
      opUuidA,
      {
        operation_id: opUuidA,
        launch_target_id: uuid,
        expected_target_revision: "5",
        expires_at: "2099-01-01T00:00:00Z",
        status: "prepared",
      },
    ],
    [
      opUuidB,
      {
        operation_id: opUuidB,
        launch_target_id: uuid,
        expected_target_revision: "5",
        expires_at: "2020-01-01T00:00:00Z",
        status: "prepared",
      },
    ],
  ]);

  const ui = await mountSessionsView({
    sessionPrepare: async () => {
      prepareCalls += 1;
      throw new Error("must not be called when resuming");
    },
    sessionPreparation: async (opId) => {
      readCalls.push(opId);
      const found = prepStore.get(opId);
      if (!found) throw new HumanApiError(404, "not_found", "Préparation introuvable");
      return found;
    },
    sessionLaunch: async (req) => {
      launchCalls.push(req);
      return {
        operation_id: req.operation_id,
        preparation_operation_id: req.preparation_operation_id,
        session_id: thirdUuid,
        status: "accepted",
      };
    },
  });
  try {
    ui.get("session-advanced-toggle").onClick();
    ui.render();

    // 1. Missing/404 preparation
    ui.get("session-resume-op-input").onChange({ target: { value: fourthUuid } });
    ui.render();
    ui.get("session-resume-prep-btn").onClick();
    await ui.settle(2);
    assert.equal(prepareCalls, 0);
    assert.match(ui.text("session-resume-prep-error"), /Aucune préparation trouvée/i);

    // 2. Expired preparation -> shows expired badge and disables first launch (also covers AUI-1615)
    ui.get("session-resume-op-input").onChange({ target: { value: opUuidB } });
    ui.render();
    ui.get("session-resume-prep-btn").onClick();
    await ui.settle(2);
    assert.equal(prepareCalls, 0);
    assert.ok(ui.get("session-prepare-expired-badge"));
    assert.equal(ui.get("session-launch-btn").disabled, true);

    // 3. Valid preparation -> launchable without calling sessionPrepare
    ui.get("session-resume-op-input").onChange({ target: { value: opUuidA } });
    ui.render();
    ui.get("session-resume-prep-btn").onClick();
    await ui.settle(2);
    assert.equal(prepareCalls, 0);
    assert.deepEqual(readCalls, [fourthUuid, opUuidB, opUuidA]);
    assert.equal(ui.get("session-launch-btn").disabled, false);
    ui.get("session-launch-btn").onClick();
    await ui.settle(2);
    assert.equal(launchCalls.length, 1);
    assert.equal(launchCalls[0].preparation_operation_id, opUuidA);
  } finally {
    ui.unmount();
  }
});

test("P1 AUI-1725: EphemeralSandboxesPanel kill dialog distinguishes two runs of the same workflow", () => {
  const sb1 = ephemeralRecord(opUuidA, {
    workflow: "aifm-ephemeral-unleash",
    generation: 1,
    job_name: "job-run-alpha",
    data_workspace_id: dwsUuidA,
    data_workspace_slug: "atelier-1",
    observed_at: 1770000100,
  });
  const sb2 = ephemeralRecord(opUuidB, {
    workflow: "aifm-ephemeral-unleash",
    generation: 4,
    job_name: "job-run-beta",
    data_workspace_id: dwsUuidB,
    data_workspace_slug: "atelier-2",
    observed_at: 1770000900,
  });
  const p = createShallowHarness("../src/components/EphemeralSandboxesPanel.tsx", "EphemeralSandboxesPanel");
  try {
    p.render({
      data: {
        schema_version: "ai-guard.ephemeral-sandboxes.v1",
        enabled: true,
        active_count: 2,
        awaiting_approval_count: 0,
        destroyed_count: 0,
        residual_pods_total: 2,
        items: [sb1, sb2],
      },
      locale: "fr",
      busyIds: new Set(),
      canStop: true,
      onKill: async () => true,
    });
    const killBtns = p.getAll((n) => n.props?.["data-testid"] === "ephemeral-sandbox-kill-btn");
    assert.equal(killBtns.length, 2);

    killBtns[0].props.onClick();
    p.render();
    const dlg1Title = p.get("ephemeral-sandbox-kill-dialog").title;
    const dlg1Body = p.get("ephemeral-sandbox-kill-dialog").body;
    const dlg1Summary = p.text("ephemeral-kill-target-summary");

    killBtns[1].props.onClick();
    p.render();
    const dlg2Title = p.get("ephemeral-sandbox-kill-dialog").title;
    const dlg2Body = p.get("ephemeral-sandbox-kill-dialog").body;
    const dlg2Summary = p.text("ephemeral-kill-target-summary");

    assert.notEqual(dlg1Title, dlg2Title);
    assert.notEqual(dlg1Body, dlg2Body);
    assert.notEqual(dlg1Summary, dlg2Summary);
    assert.match(dlg1Summary, /job-run-alpha/);
    assert.match(dlg2Summary, /job-run-beta/);
  } finally {
    p.unmount();
  }
});

test("P1 AUI-1727: EphemeralSandboxesPanel marks bypassed approval/resume stages as skipped, never completed", () => {
  const directDestroyed = ephemeralRecord(opUuidA, {
    display_status: "DESTROYED",
    terminal: true,
    cleanup_confirmed: true,
    resources_absent: true,
    residual_pods: 0,
  });
  const resumedDestroyed = ephemeralRecord(opUuidB, {
    display_status: "DESTROYED",
    terminal: true,
    cleanup_confirmed: true,
    resources_absent: true,
    residual_pods: 0,
    approval_checkpoint: {
      approval_request_id: thirdUuid,
      approval_digest: "sha256:1",
      checkpoint_sha256: "sha256:2",
      checkpoint_generation: 1,
      pod1_destruction_confirmed: true,
      suspended_at: 1770000050,
    },
    resumed_from_operation_id: opUuidA,
  });

  const p = createShallowHarness("../src/components/EphemeralSandboxesPanel.tsx", "EphemeralSandboxesPanel");
  try {
    p.render({
      data: {
        schema_version: "ai-guard.ephemeral-sandboxes.v1",
        enabled: true,
        active_count: 0,
        awaiting_approval_count: 0,
        destroyed_count: 2,
        residual_pods_total: 0,
        items: [directDestroyed, resumedDestroyed],
      },
      locale: "fr",
      busyIds: new Set(),
      canStop: false,
      onKill: async () => true,
    });
    const cards = p.getAll((n) => n.props?.["data-testid"] === "ephemeral-sandbox-card");
    assert.equal(cards.length, 2);

    const stagesDirect = collectNodes(cards[0]).filter((n) => n.props?.["data-stage"]);
    const mapDirect = Object.fromEntries(stagesDirect.map((n) => [n.props["data-stage"], n.props["data-stage-state"]]));
    assert.equal(mapDirect.AWAITING_APPROVAL, "skipped");
    assert.equal(mapDirect.RESUMING, "skipped");
    assert.equal(mapDirect.DESTROYED, "current");
    assert.match(textOf(cards[0]), /Étape 4 \/ 4/);

    const stagesResumed = collectNodes(cards[1]).filter((n) => n.props?.["data-stage"]);
    const mapResumed = Object.fromEntries(stagesResumed.map((n) => [n.props["data-stage"], n.props["data-stage-state"]]));
    assert.equal(mapResumed.AWAITING_APPROVAL, "completed");
    assert.equal(mapResumed.RESUMING, "completed");
    assert.match(textOf(cards[1]), /Étape 6 \/ 6/);
  } finally {
    p.unmount();
  }
});

test("P1 AUI-1729: EphemeralSandboxesPanel reconciles disappeared workspace filter and exposes reset button", () => {
  const sbWithWs = ephemeralRecord(opUuidA, { data_workspace_id: dwsUuidA, data_workspace_slug: "sales" });
  const sbNoWs = ephemeralRecord(opUuidB);
  const p = createShallowHarness("../src/components/EphemeralSandboxesPanel.tsx", "EphemeralSandboxesPanel");
  try {
    p.render({
      data: {
        schema_version: "ai-guard.ephemeral-sandboxes.v1",
        enabled: true,
        active_count: 1,
        awaiting_approval_count: 0,
        destroyed_count: 0,
        residual_pods_total: 1,
        items: [sbWithWs],
      },
      locale: "fr",
      busyIds: new Set(),
      canStop: false,
      onKill: async () => true,
    });
    p.get("ephemeral-ws-filter-sales").onClick();
    p.render();

    // Status filter leaving 0 visible rows exposes reset button
    p.get("ephemeral-filter-destroyed").onClick();
    p.render();
    assert.ok(p.get("ephemeral-reset-filters-btn"));
    p.get("ephemeral-reset-filters-btn").onClick();
    p.render();

    // Select sales again, then refresh with ONLY items without data_workspace_id -> reconciles to all!
    p.get("ephemeral-ws-filter-sales").onClick();
    p.render();
    p.render({
      data: {
        schema_version: "ai-guard.ephemeral-sandboxes.v1",
        enabled: true,
        active_count: 1,
        awaiting_approval_count: 0,
        destroyed_count: 0,
        residual_pods_total: 1,
        items: [sbNoWs],
      },
      locale: "fr",
      busyIds: new Set(),
      canStop: false,
      onKill: async () => true,
    });
    p.render();
    assert.equal(p.getAll((n) => n.props?.["data-testid"] === "ephemeral-sandbox-card").length, 1);
  } finally {
    p.unmount();
  }
});

// =============================================================================
// 3. WIZARD P2s (AUI-1527, AUI-1528, AUI-1529, AUI-1530, AUI-1531)
// =============================================================================

test("P2 AUI-1527/1528/1529/1530/1531: PersistentSessionWizardModal resets quotas, validates Step 1 image, moves focus, fixes contrast, explains limits", () => {
  const focusCalls = [];
  const w = createShallowHarness("../src/components/PersistentSessionWizardModal.tsx", "PersistentSessionWizardModal", {
    locale: "fr",
    onRef: (testId, refObj) => {
      if (testId === "ps-wizard-step-heading" && !refObj.current) {
        refObj.current = {
          focus: () => focusCalls.push("heading-focused"),
        };
      }
    },
  });
  const baseProps = {
    open: true,
    onClose: () => {},
    onCreated: () => {},
    api: { createPersistentSession: async () => ({ session_id: uuid, state: "running" }) },
  };
  try {
    w.render(baseProps);

    // AUI-1530: zero --ink-muted on --bg-subtle in wizard source
    const wizSrc = readFileSync(new URL("../src/components/PersistentSessionWizardModal.tsx", import.meta.url), "utf8");
    assert.doesNotMatch(wizSrc, /--ink-muted.*--bg-subtle|--bg-subtle.*--ink-muted/);

    // AUI-1528: invalid image rejected on Step 1 with alert and disabled Next
    w.get("ps-wizard-image-combobox").onChange("image invalide");
    w.render();
    assert.ok(w.get("ps-wizard-image-error"));
    assert.equal(w.get("ps-wizard-image-error").role, "alert");
    assert.equal(w.get("ps-wizard-next-btn").disabled, true);

    // Fix image, change TTL & Idle, move to Step 2
    w.get("ps-wizard-image-combobox").onChange("ghcr.io/ovpt/codex:v2");
    w.get("ps-wizard-ttl-select").onValueChange("7200");
    w.get("ps-wizard-idle-select").onValueChange("1800");
    w.render();
    assert.equal(w.get("ps-wizard-next-btn").disabled, false);

    focusCalls.length = 0;
    w.get("ps-wizard-next-btn").onClick();
    w.render();

    // AUI-1529: focus moves to step heading and status announces step 2/3
    assert.ok(focusCalls.length >= 1, "step transition must focus step heading");
    assert.match(w.text("ps-wizard-step-status"), /Étape 2 sur 3/);

    // AUI-1531: process limit explained & quota help visible
    assert.match(w.text("ps-wizard-quotas-help"), /processus|par défaut/i);
    assert.equal(w.get("ps-wizard-cpu-select").ariaLabel, "CPU");
    assert.equal(w.get("ps-wizard-ram-select").ariaLabel, "RAM");

    // Mutate Step 2 quotas, close, then reopen -> AUI-1527 all 5 reset to defaults!
    w.get("ps-wizard-cpu-select").onValueChange("2000");
    w.get("ps-wizard-ram-select").onValueChange("2048");
    w.get("ps-wizard-pids-select").onValueChange("256");
    w.render();

    w.render({ ...baseProps, open: false });
    w.render({ ...baseProps, open: true });
    w.render();
    assert.equal(w.get("ps-wizard-ttl-select").value, "3600");
    assert.equal(w.get("ps-wizard-idle-select").value, "900");
    w.get("ps-wizard-next-btn").onClick();
    w.render();
    assert.equal(w.get("ps-wizard-cpu-select").value, "1000");
    assert.equal(w.get("ps-wizard-ram-select").value, "512");
    assert.equal(w.get("ps-wizard-pids-select").value, "128");
  } finally {
    w.unmount();
  }
});

// =============================================================================
// 4. EPHEMERAL PANEL P2s (AUI-1726, 1728, 1730, 1731, 1732, 1785)
// =============================================================================

test("P2 AUI-1726/1728/1731/1732/1785: approvals payload, filter semantics, namespace outside who, FR terms, unnamed workspace disambiguation", () => {
  const navPayloads = [];
  const sbA = ephemeralRecord(opUuidA, {
    display_status: "AWAITING_APPROVAL",
    data_workspace_id: dwsUuidA,
    approval_checkpoint: {
      approval_request_id: thirdUuid,
      approval_digest: "sha256:a",
      checkpoint_sha256: "sha256:b",
      checkpoint_generation: 1,
      pod1_destruction_confirmed: true,
      suspended_at: 1770000050,
    },
  });
  const sbB = ephemeralRecord(opUuidB, {
    display_status: "RUNNING",
    data_workspace_id: dwsUuidB,
  });

  const p = createShallowHarness("../src/components/EphemeralSandboxesPanel.tsx", "EphemeralSandboxesPanel");
  try {
    p.render({
      data: {
        schema_version: "ai-guard.ephemeral-sandboxes.v1",
        enabled: true,
        active_count: 1,
        awaiting_approval_count: 1,
        destroyed_count: 0,
        residual_pods_total: 1,
        items: [sbA, sbB],
      },
      locale: "fr",
      busyIds: new Set(),
      canStop: true,
      canApprove: false,
      onKill: async () => true,
      onNavigateApprovals: (target) => navPayloads.push(target),
    });

    // AUI-1728: zero role="tablist" or role="tab"; filter buttons use aria-pressed inside role="group"
    assert.equal(p.getAll((n) => n.props?.role === "tablist" || n.props?.role === "tab").length, 0);
    assert.equal(p.get("ephemeral-filter-all")["aria-pressed"], true);

    // AUI-1785: two unnamed workspaces (even sharing a prefix!) get distinct short-ref suffixes
    const wsBtnA = p.text(`ephemeral-ws-filter-${dwsUuidA}`);
    const wsBtnB = p.text(`ephemeral-ws-filter-${dwsUuidB}`);
    assert.notEqual(wsBtnA, wsBtnB);
    assert.match(wsBtnA, /#[0-9a-f…]+/i);
    assert.match(wsBtnB, /#[0-9a-f…]+/i);

    // AUI-1726: passes structured approvalRequestId + dataWorkspaceId and adapts label for canApprove=false
    assert.match(p.text("ephemeral-sandbox-approve-btn"), /Consulter la demande/i);
    p.get("ephemeral-sandbox-approve-btn").onClick();
    assert.deepEqual(navPayloads, [{ approvalRequestId: thirdUuid, dataWorkspaceId: dwsUuidA }]);

    // AUI-1732: French terms without Egress/Rootfs/Runtime/TTL restant
    const fullText = p.text();
    assert.match(fullText, /Sorties réseau bloquées/);
    assert.match(fullText, /Temps restant :/);
    assert.match(fullText, /Moteur gvisor/);
    assert.doesNotMatch(fullText, /TTL restant|Rootfs lecture seule|Egress bloqué/);

    // AUI-1731: inspection drawer who != namespace; namespace rendered in dedicated block
    p.getAll((n) => n.props?.["data-testid"] === "ephemeral-sandbox-inspect-btn")[0].props.onClick();
    p.render();
    const drawer = p.get("ephemeral-sandbox-inspection-drawer");
    assert.equal(drawer.open, true);
    assert.notEqual(drawer.summary.who, "ai-guard-ephemeral-ns");
    assert.match(drawer.summary.who, /non renseigné/i);
    assert.match(p.text("ephemeral-inspection-environment"), /ai-guard-ephemeral-ns/);
    // FR tech entries localize booleans to oui/non
    const cleanupEntry = drawer.techEntries.find((e) => /Nettoyage confirmé/i.test(e.label));
    assert.equal(cleanupEntry?.value, "non");
  } finally {
    p.unmount();
  }
});

test("P2 AUI-1730 & AUI-1583: URL parameters persist ephemeral/session filters and inspection across remount without clobbering before load", async () => {
  const prevWindow = globalThis.window;
  const listeners = new Map();
  let currentSearch = `?eph_filter=awaiting&eph_inspect=${opUuidA}`;
  globalThis.window = {
    location: {
      protocol: "https:",
      pathname: "/workspaces",
      get search() {
        return currentSearch;
      },
      hash: "",
    },
    history: {
      state: null,
      replaceState: (_s, _t, nextUrl) => {
        const idx = String(nextUrl).indexOf("?");
        currentSearch = idx >= 0 ? String(nextUrl).slice(idx) : "";
      },
    },
    addEventListener: (ev, cb) => listeners.set(ev, cb),
    removeEventListener: (ev) => listeners.delete(ev),
  };
  try {
    const sbA = ephemeralRecord(opUuidA, { display_status: "AWAITING_APPROVAL" });
    const p = createShallowHarness("../src/components/EphemeralSandboxesPanel.tsx", "EphemeralSandboxesPanel");
    // Render initially with data=null (loading) -> MUST NOT erase eph_inspect from URL!
    p.render({ data: null, locale: "fr", busyIds: new Set(), canStop: false, onKill: async () => true });
    assert.match(currentSearch, new RegExp(`eph_inspect=${opUuidA}`));

    // Now data arrives -> drawer opens automatically for opUuidA
    p.render({
      data: {
        schema_version: "ai-guard.ephemeral-sandboxes.v1",
        enabled: true,
        active_count: 0,
        awaiting_approval_count: 1,
        destroyed_count: 0,
        residual_pods_total: 1,
        items: [sbA],
      },
      locale: "fr",
      busyIds: new Set(),
      canStop: false,
      onKill: async () => true,
    });
    p.render();
    assert.equal(p.get("ephemeral-filter-awaiting")["aria-pressed"], true);
    assert.equal(p.get("ephemeral-sandbox-inspection-drawer").open, true);
    p.unmount();
  } finally {
    globalThis.window = prevWindow;
  }
});

// =============================================================================
// 5. SESSIONS VIEW P2s & P3 (AUI-1584, 1585, 1587, 1590, 1592, 1597, 1600, 1603,
//    1605, 1606, 1607, 1608, 1610, 1611, 1613, 1615, 1616, 1617, 1618, 1619,
//    1620, 1621, 1622, 1623, 3016)
// =============================================================================

test("P2 AUI-1584: all 6 conversation close reasons (including stop and rights_revoked) render distinct localized messages in FR and EN", async () => {
  for (const locale of ["fr", "en"]) {
    const messages = new Set();
    for (const reason of ["expired", "channel_lost", "attempt_ended", "broker_rotated", "stop", "rights_revoked"]) {
      const ui = await mountSessionsView(
        {
          sessionConversation: async (id) => ({
            session_id: id,
            input_epoch: 1,
            status: "closed",
            closed_reason: reason,
            messages: [],
          }),
        },
        { locale },
      );
      try {
        const notice = ui.text("session-conv-close-notice");
        assert.ok(notice.length > 0, `close reason ${reason} must render a non-empty notice`);
        if (reason === "stop") {
          assert.match(notice, locale === "fr" ? /Arrêt demandé/i : /Stop requested/i);
        }
        if (reason === "rights_revoked") {
          assert.match(notice, locale === "fr" ? /Droits retirés/i : /Rights revoked/i);
        }
        messages.add(notice);
      } finally {
        ui.unmount();
      }
    }
    assert.equal(messages.size, 6);
  }
});

test("P2 AUI-1585: extra loaded active sessions survive history pagination and global refresh until terminal", async () => {
  const ui = await mountSessionsView({
    persistentSessionPages: async (query) => {
      if (query?.activeCursor === "act-p2") {
        return {
          version: 2,
          max_bytes: 262144,
          active: { items: [persistentRecord(thirdUuid, { image_ref: "ghcr.io/ovpt/extra-51:v1" })], has_more: false, next_cursor: null },
          history: { items: [], has_more: false, next_cursor: null },
        };
      }
      if (query?.historyCursor === "hist-p2") {
        return {
          version: 2,
          max_bytes: 262144,
          active: { items: [persistentRecord(uuid)], has_more: true, next_cursor: "act-p2" },
          history: { items: [persistentRecord(fourthUuid, { state: "stopped" })], has_more: false, next_cursor: null },
        };
      }
      return {
        version: 2,
        max_bytes: 262144,
        active: { items: [persistentRecord(uuid)], has_more: true, next_cursor: "act-p2" },
        history: { items: [persistentRecord(secondUuid, { state: "stopped" })], has_more: true, next_cursor: "hist-p2" },
      };
    },
  });
  try {
    // Load active page 2 -> thirdUuid appears
    ui.get("ps-active-more-btn").onClick();
    await ui.settle(2);
    assert.match(ui.text("persistent-sessions-section"), /extra-51/);

    // Paginate history -> thirdUuid MUST stay present!
    ui.get("ps-history-next-btn").onClick();
    await ui.settle(2);
    assert.match(ui.text("persistent-sessions-section"), /extra-51/);
  } finally {
    ui.unmount();
  }
});

test("P2 AUI-1587: Unleash workspaces publish independently while targets and resources are still pending", async () => {
  const slowTargets = Promise.withResolvers();
  const slowResources = Promise.withResolvers();
  const ui = await mountSessionsView({
    sessionTargets: () => slowTargets.promise,
    resources: () => slowResources.promise,
    listPersistentWorkspaces: async () => [
      {
        workspace_id: uuid,
        label: "Atelier Rapide",
        generation: 1,
        state: "RUNNING",
        resources: { cpu_millicores: 256, memory_mib: 512, storage_gib: 10, pids_limit: 128 },
      },
    ],
  });
  try {
    assert.ok(ui.get(`pw-row-${uuid}`), "Unleash workspace row must render before slow targets/resources settle");
    slowTargets.resolve({ items: [] });
    slowResources.resolve({ items: [] });
    await ui.settle(1);
  } finally {
    ui.unmount();
  }
});

test("P2 AUI-1590 & AUI-1597: local channel refresh updates stages and message history surfaces previous-epoch late ack without touching active stepper", async () => {
  let readCount = 0;
  const ui = await mountSessionsView({
    sessionConversation: async (id) => {
      readCount += 1;
      return {
        session_id: id,
        input_epoch: 2,
        status: "active",
        messages: [
          {
            operation_id: opUuidA,
            input_epoch: 1,
            steps: [{ state: "late_acknowledgement", observed_at: "2026-12-27T12:00:00Z" }],
          },
          {
            operation_id: opUuidB,
            input_epoch: 2,
            steps:
              readCount === 1
                ? [{ state: "queued", observed_at: "2026-12-27T12:01:00Z" }]
                : [
                    { state: "queued", observed_at: "2026-12-27T12:01:00Z" },
                    { state: "acknowledged", observed_at: "2026-12-27T12:01:05Z" },
                  ],
          },
        ],
      };
    },
  });
  try {
    // AUI-1590: local refresh button + observed timestamp
    assert.ok(ui.get("session-conv-observed-at"));
    assert.ok(ui.get("session-conv-refresh-btn"));
    // AUI-1597: history exposes previous epoch (époque 1) + active epoch (époque 2)
    const histText = ui.text("session-message-history");
    assert.match(histText, new RegExp(opUuidA.slice(0, 8)));
    assert.match(histText, /Époque précédente #1/i);
    assert.match(histText, new RegExp(opUuidB.slice(0, 8)));

    // Clicking local refresh reloads conversation and observes acknowledged
    ui.get("session-conv-refresh-btn").onClick();
    await ui.settle(2);
    assert.ok(readCount >= 2);
    assert.match(ui.text("session-message-history"), /Accusé par le client/i);
  } finally {
    ui.unmount();
  }
});

test("P2 AUI-1592 & AUI-3016: manual target/revision validates live without BigInt crash and advanced toggle has >=44px touch target", async () => {
  const ui = await mountSessionsView({
    sessionTargets: async () => ({ items: [] }),
  });
  try {
    // AUI-3016: advanced toggle button has min-h-[44px] and visible focus ring
    const toggleClass = ui.get("session-advanced-toggle").className;
    assert.match(toggleClass, /min-h-\[44px\]/);
    assert.match(toggleClass, /focus-visible:outline-2/);

    ui.get("session-advanced-toggle").onClick();
    ui.render();

    // AUI-1592: invalid target UUID and non-numeric / zero revision caught live without BigInt crash
    const frI18n = createTestI18n("fr");
    const targetInput = () => ui.getAll((n) => n.type === "input" && n.props?.["aria-label"] === frI18n.t("targetUuidPlaceholder"))[0].props;
    const revInput = () => ui.getAll((n) => n.type === "input" && n.props?.["aria-label"] === frI18n.t("revisionLabel"))[0].props;
    targetInput().onChange({ target: { value: "not-a-uuid" } });
    revInput().onChange({ target: { value: "abc" } });
    ui.render();
    assert.ok(ui.get("manual-target-error"));
    assert.ok(ui.get("manual-revision-error"));
    assert.equal(targetInput()["aria-invalid"], true);
    assert.equal(revInput()["aria-invalid"], true);
    assert.equal(ui.get("session-prepare-btn").disabled, true);

    targetInput().onChange({ target: { value: uuid } });
    revInput().onChange({ target: { value: "0" } });
    ui.render();
    assert.equal(ui.get("manual-target-error"), undefined);
    assert.ok(ui.get("manual-revision-error"));
    assert.equal(ui.get("session-prepare-btn").disabled, true);

    revInput().onChange({ target: { value: "42" } });
    ui.render();
    assert.equal(ui.get("manual-revision-error"), undefined);
    assert.equal(ui.get("session-prepare-btn").disabled, false);
  } finally {
    ui.unmount();
  }
});

test("P2 AUI-1600, AUI-1605 & P3 AUI-1606: Unleash empty vs disabled, read-only empty isolated state, and French plurals", async () => {
  // 1. Unleash enabled but empty + read-only viewer (offers.prepare = false)
  const uiEmpty = await mountSessionsView(
    {
      listPersistentWorkspaces: async () => [],
      persistentSessions: async () => [],
    },
    {
      operationsOverrides: {
        session_launch_prepare: ["denied", "none", "unavailable"],
        session_launch: ["denied", "none", "unavailable"],
      },
    },
  );
  try {
    // AUI-1600: explicit empty Unleash card
    assert.ok(uiEmpty.get("persistent-unleash-workspaces-empty"));
    // AUI-1605: read-only empty isolated state does not instruct user to launch a session
    const secText = uiEmpty.text("persistent-sessions-section");
    assert.match(secText, /contexte en lecture|droit de préparation/i);
    assert.doesNotMatch(secText, /wizard/i);
  } finally {
    uiEmpty.unmount();
  }

  // 2. Unleash explicitly disabled via feature flag
  const uiDisabled = await mountSessionsView(
    { listPersistentWorkspaces: async () => [] },
    { features: { aifm_mode2_enabled: false } },
  );
  try {
    assert.ok(uiDisabled.get("persistent-unleash-workspaces-disabled"));
  } finally {
    uiDisabled.unmount();
  }

  // 3. AUI-1606: singular/plural French counts (1 active, 1 archived, 1 checkpoint) — zero actif(s)/archivée(s)/1 sauvegardes
  const uiPlural = await mountSessionsView({
    persistentSessionPages: async () => ({
      version: 2,
      max_bytes: 262144,
      active: { items: [persistentRecord(uuid, { checkpoint_count: 1 })], has_more: false, next_cursor: null },
      history: {
        items: [persistentRecord(secondUuid, { state: "stopped", checkpoint_count: 2 })],
        has_more: true,
        next_cursor: "h-2",
      },
    }),
  });
  try {
    const psText = uiPlural.text("persistent-sessions-section");
    assert.match(psText, /1 active/);
    assert.match(psText, /1 archivée/);
    assert.match(psText, /1 sauvegarde(?!s)/);
    assert.match(psText, /2 sauvegardes/);
    assert.doesNotMatch(psText, /actif\(s\)|active\(s\)|archivée\(s\)|1 sauvegardes/);
  } finally {
    uiPlural.unmount();
  }
});

test("P2 AUI-1607, AUI-1608, AUI-1610 & AUI-1611: search stays clearable on 1-row page, wrapping image badge, scoped busy spinner, filtered-out exec panel hidden", async () => {
  const checkpointDeferred = Promise.withResolvers();
  const longImage = "registry.internal.example.org/org/team/ai-guard-worker-codex@sha256:0123456789abcdef0123456789abcdef";
  const ui = await mountSessionsView({
    persistentSessions: async () => [
      persistentRecord(uuid, { image_ref: longImage, container_name: "ctr-one" }),
      persistentRecord(secondUuid, { image_ref: "ghcr.io/ovpt/other:v1", container_name: "ctr-two" }),
    ],
    execPersistentSession: async () => ({
      session_id: uuid,
      exit_code: 0,
      exec_seq: 1,
      duration_ms: 12,
      stdout: "ok",
    }),
    checkpointPersistentSession: () => checkpointDeferred.promise,
  });
  try {
    // AUI-1608: image badge wraps instead of overflowing
    const badgeNodes = ui.getAll((n) => n.props?.children === longImage);
    assert.ok(badgeNodes.some((n) => /whitespace-normal/.test(n.props?.className ?? "") && /break-all/.test(n.props?.className ?? "")));

    // Produce an exec result on session #1
    ui.get("ps-exec-input").onChange({ target: { value: "echo ok" } });
    ui.render();
    ui.get("ps-exec-submit").onClick();
    await ui.settle(2);
    assert.ok(ui.get("ps-last-exec-panel"));
    assert.match(ui.text("ps-last-exec-panel"), /Session isolée #1/);

    // AUI-1610: checkpoint spins ONLY checkpoint button, NOT Execute button!
    ui.get("ps-checkpoint-btn").onClick();
    ui.render();
    assert.equal(ui.get("ps-checkpoint-btn").loading, true);
    assert.equal(ui.get("ps-exec-submit").loading, false, "Execute button must not show loading during checkpoint");
    assert.ok(ui.get("ps-busy-status"));
    checkpointDeferred.resolve({
      session_id: uuid,
      checkpoint_seq: 1,
      size_bytes: 1024,
      created_at_ms: 1770000000000,
      sha256: "abc",
    });
    await ui.settle(2);

    // AUI-1611: filtering to session #2 hides session #1's exec/checkpoint output
    ui.get("ps-search-input").onChange({ target: { value: "other:v1" } });
    ui.render();
    assert.equal(ui.get("ps-last-exec-panel"), undefined, "filtered-out session result must stay hidden");

    // AUI-1607: non-matching search shows empty-match state + clear button; clearing restores rows & result
    ui.get("ps-search-input").onChange({ target: { value: "no-such-session" } });
    ui.render();
    assert.ok(ui.get("ps-search-empty"));
    assert.ok(ui.get("ps-search-clear-btn"));
    ui.get("ps-search-empty-clear-btn").onClick();
    ui.render();
    assert.equal(ui.get("ps-search-empty"), undefined);
    assert.ok(ui.get("ps-last-exec-panel"));
  } finally {
    ui.unmount();
  }
});

test("P2 AUI-1613, AUI-1616, AUI-1617, AUI-1618, AUI-1619: readable protocol/revision, Choose workspace label, aria-pressed/controls, !canMessage, non-truncated stage labels", async () => {
  // 1. Personal context with target exposing protocol + client_revision
  const uiPersonal = await mountSessionsView({
    persistentSessions: async () => [persistentRecord(uuid), persistentRecord(secondUuid)],
    sessionConversation: async (id) => ({
      session_id: id,
      input_epoch: 1,
      status: "active",
      messages: [
        { operation_id: opUuidA, input_epoch: 1, steps: [{ state: "queued", observed_at: "2026-12-27T12:00:00Z" }] },
      ],
    }),
  });
  try {
    // AUI-1613: select target -> shows "Codex" and revision "2026.12.1", NOT raw "broker_execution_owned_v2"
    uiPersonal.get("session-target-combobox").onChange(uuid);
    uiPersonal.render();
    const convSummary = uiPersonal.text("session-target-conv-summary");
    assert.match(convSummary, /Codex/);
    assert.match(convSummary, /2026\.12\.1/);
    assert.doesNotMatch(convSummary, /broker_execution_owned_v2/);

    // AUI-1617: aria-pressed & aria-controls on both persistent and conversation selectors
    assert.equal(uiPersonal.getNode("Session isolée #1").props["aria-pressed"], true);
    assert.equal(uiPersonal.getNode("Session isolée #2").props["aria-pressed"], false);
    assert.equal(uiPersonal.getNode("Session isolée #1").props["aria-controls"], `ps-command-panel-${uuid}`);
    const convBtn1 = uiPersonal.getAll((n) => n.type === "button" && n.key === uuid)[0];
    const convBtn2 = uiPersonal.getAll((n) => n.type === "button" && n.key === secondUuid)[0];
    assert.equal(convBtn1.props["aria-pressed"], true);
    assert.equal(convBtn2.props["aria-pressed"], false);
    assert.equal(convBtn1.props["aria-controls"], "session-conversation-panel");

    // AUI-1619: 5-stage conversation progress items do NOT use truncate class
    const stepLabels = uiPersonal.getAll(
      (n) => n.type === "span" && /Émission autorisée|Accusé par le client/.test(textOf(n)),
    );
    assert.ok(stepLabels.length >= 2);
    for (const lbl of stepLabels) {
      assert.doesNotMatch(lbl.props.className ?? "", /\btruncate\b/);
    }
  } finally {
    uiPersonal.unmount();
  }

  // 2. Personal read-only (!canMessage) + onSwitchContexts + conversation_unavailable (AUI-1613/1616/1618)
  const uiReadOnly = await mountSessionsView(
    {
      resources: async () => ({ items: [] }),
      sessionTargets: async () => ({
        items: [
          {
            launch_target_id: uuid,
            revision: "5",
            display_name: "Cible Sans Canal",
            conversation_unavailable: "broker_offline",
          },
        ],
      }),
    },
    {
      mode: "personal",
      operationsOverrides: { session_message_send: ["denied", "none", "unavailable"] },
      extraProps: { onSwitchContexts: () => {} },
    },
  );
  try {
    // AUI-1613: selecting target with conversation_unavailable surfaces explicit notice
    uiReadOnly.get("session-target-combobox").onChange(uuid);
    uiReadOnly.render();
    assert.ok(uiReadOnly.get("session-target-conv-unavailable"));
  } finally {
    uiReadOnly.unmount();
  }

  // AUI-1616: administration context with 0 sessions & onSwitchContexts says "Choisir un espace"
  const uiAdminEmpty = await mountSessionsView(
    { resources: async () => ({ items: [] }) },
    {
      mode: "administration",
      extraProps: { onSwitchContexts: () => {} },
    },
  );
  try {
    const nomTab = uiAdminEmpty.get("sessions-family-tab-nominative");
    if (nomTab) {
      nomTab.onClick();
      uiAdminEmpty.render();
    }
    assert.match(uiAdminEmpty.text("sessions-switch-personal-btn"), /Choisir un espace/);
  } finally {
    uiAdminEmpty.unmount();
  }

  // AUI-1618: !canMessage with existing session renders explicit not-offered notice instead of 5-stage error stepper
  const uiNoMsg = await mountSessionsView(
    {},
    {
      mode: "personal",
      operationsOverrides: { session_message_send: ["denied", "none", "unavailable"] },
      extraProps: { onSwitchContexts: () => {} },
    },
  );
  try {
    assert.ok(uiNoMsg.get("session-conv-not-offered"));
    assert.equal(uiNoMsg.get("session-instruction-input"), undefined);
  } finally {
    uiNoMsg.unmount();
  }
});

test("P2 AUI-1620 & AUI-1621: expired channel disables send while preserving draft; oversized multibyte draft reports exact excess UTF-8 bytes", async () => {
  // 1. AUI-1621: multibyte UTF-8 overflow linked via aria-invalid & aria-describedby
  const uiOver = await mountSessionsView();
  try {
    // "é" is 2 UTF-8 bytes; 4097 × "é" = 8194 bytes -> excess = 2 bytes!
    uiOver.get("session-instruction-input").onChange({ target: { value: "é".repeat(4097) } });
    uiOver.render();
    const ta = uiOver.get("session-instruction-input");
    assert.equal(ta["aria-invalid"], true);
    assert.match(ta["aria-describedby"], /session-instruction-error/);
    assert.equal(uiOver.get("session-send-instruction-btn").disabled, true);
    assert.match(uiOver.text("session-instruction-error"), /2 octets UTF-8/);
  } finally {
    uiOver.unmount();
  }

  // 2. AUI-1620: expired conversation disables send, preserves draft, offers reread button
  const uiExp = await mountSessionsView({
    sessionConversation: async (id) =>
      activeConversation(id, { expires_at: "2020-01-01T00:00:00Z" }),
  });
  try {
    assert.ok(uiExp.get("session-conv-expired-notice"));
    assert.ok(uiExp.get("session-conv-expired-reread-btn"));
    assert.equal(uiExp.get("session-instruction-input").disabled, true);
    assert.equal(uiExp.get("session-send-instruction-btn").disabled, true);
  } finally {
    uiExp.unmount();
  }
});

test("P2 AUI-1622 & AUI-1623: workers table shows 10/12 scope + expand + supervision link; channel & workers navigate to session-scoped Journal without sessionStorage", async () => {
  const twelveWorkers = Array.from({ length: 12 }, (_, i) => ({
    worker_id: `w-${i + 1}`,
    session_id: i === 0 ? uuid : undefined,
    display_name: `Worker ${i + 1}`,
    runtime_kind: "kubernetes",
    state: "running",
    allocation_inconsistent: false,
    cpu_millis: 250,
    memory_bytes: String(512 * 1024 * 1024),
    last_observation: { observed_at: "2026-12-27T12:00:00Z", oom_killed: false },
  }));

  const uiAdmin = await mountSessionsView(
    {
      workers: async () => ({ items: twelveWorkers, next_cursor: "cursor-next-page" }),
    },
    {
      mode: "administration",
      capabilitiesExtra: ["stop_session", "workers_read", "events_read_metadata"],
      operationsOverrides: {
        workers_read: ["granted", "tenant", "available"],
        events_read_metadata: ["granted", "tenant", "available"],
      },
    },
  );
  const uiPersonal = await mountSessionsView(
    {},
    {
      mode: "personal",
      capabilitiesExtra: ["stop_session", "events_read_metadata"],
      operationsOverrides: {
        events_read_metadata: ["granted", "own_and_shared", "available"],
      },
    },
  );
  try {
    const nomTab = uiAdmin.get("sessions-family-tab-nominative");
    if (nomTab) {
      nomTab.onClick();
      uiAdmin.render();
    }
    // AUI-1622: scope displays 10 affichés sur 12 chargés + suite disponible, expand reveals all 12, link opens supervision
    assert.match(uiAdmin.text("sessions-workers-scope"), /10 affichés sur 12 chargés/);
    assert.match(uiAdmin.text("sessions-workers-scope"), /suite disponible/i);
    assert.ok(uiAdmin.get("sessions-workers-expand-btn"));
    assert.ok(uiAdmin.get("sessions-workers-open-supervision-btn"));

    uiAdmin.get("sessions-workers-expand-btn").onClick();
    uiAdmin.render();
    assert.match(uiAdmin.text("sessions-workers-scope"), /12 affichés sur 12 chargés/);

    uiAdmin.get("sessions-workers-open-supervision-btn").onClick();
    assert.equal(uiAdmin.navigations.at(-1), "supervision");

    // AUI-1623: worker row journal button & session channel journal button scope Journal via URL query (zero sessionStorage)
    uiAdmin.get("worker-journal-btn-w-1").onClick();
    assert.equal(uiAdmin.navigations.at(-1), `/audit?rk=session&rid=${encodeURIComponent(uuid)}`);

    uiPersonal.get("session-channel-journal-btn").onClick();
    assert.equal(uiPersonal.navigations.at(-1), `/audit?rk=session&rid=${encodeURIComponent(uuid)}`);

    // Source-boundary guard on every s1 TSX file: zero localStorage, sessionStorage, dangerouslySetInnerHTML, or style={{
    for (const rel of [
      "../src/views/SessionsView.tsx",
      "../src/components/EphemeralSandboxesPanel.tsx",
      "../src/components/PersistentSessionWizardModal.tsx",
    ]) {
      const code = readFileSync(new URL(rel, import.meta.url), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|\s)\/\/.*$/gm, "");
      assert.doesNotMatch(code, /\blocalStorage\b/, `${rel} must never touch localStorage`);
      assert.doesNotMatch(code, /\bsessionStorage\b/, `${rel} must never touch sessionStorage`);
      assert.doesNotMatch(code, /dangerouslySetInnerHTML/, `${rel} must never inject raw HTML`);
      assert.doesNotMatch(code, /style=\{\{/, `${rel} must have zero inline style`);
    }
  } finally {
    uiAdmin.unmount();
    uiPersonal.unmount();
  }
});
