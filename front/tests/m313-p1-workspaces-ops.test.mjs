import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { ephemeralSandboxStageStates } from "../src/ephemeral-sandboxes-model.ts";
import { HumanApiError } from "../src/human-api.ts";
import { parseUsagePage } from "../src/admin-model.ts";
import { catalogue, context, principal, resource, secondUuid, uuid, workerOperations } from "./human-fixtures.mjs";
import { quotaBody } from "./admin-fixtures.mjs";
import { shallowView, textOf as harnessTextOf } from "./r2-view-harness.mjs";

const thirdUuid = "33333333-3333-4333-8333-333333333333";
const opUuidA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const dwsUuidA = "dddddddd-1111-4111-8111-111111111111";

const _open = [];
afterEach(() => {
  while (_open.length) {
    try {
      _open.pop().close();
    } catch {
      // ignore
    }
  }
});

function loadI18nMessages() {
  const file = new URL("../src/i18n/index.tsx", import.meta.url);
  const src = readFileSync(file, "utf8");
  const start = src.indexOf("const MESSAGES =");
  const end = src.indexOf("} as const;", start);
  const expr = src.slice(start + "const MESSAGES =".length, end + 1);
  return compileFunction(`return (${expr});`, [])();
}

const I18N_MESSAGES = loadI18nMessages();
const COMPILED_CACHE = new Map();

function getCompiled(viewPath) {
  const file = new URL(`../src/${viewPath}.tsx`, import.meta.url);
  const src = readFileSync(file, "utf8");
  const cached = COMPILED_CACHE.get(viewPath);
  if (cached && cached.src === src) return cached.fn;
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const fn = compileFunction(outputText, ["exports", "require"]);
  COMPILED_CACHE.set(viewPath, { src, fn });
  return fn;
}

function collectNodes(node, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out);
    return out;
  }
  if (!node || typeof node !== "object") return out;
  if (node.props) {
    out.push({
      ...node.props,
      tag: typeof node.type === "string" ? node.type : String(node.type),
      key: node.key,
    });
    collectNodes(node.props.title, out);
    collectNodes(node.props.subtitle, out);
    collectNodes(node.props.description, out);
    collectNodes(node.props.action, out);
    collectNodes(node.props.footer, out);
    collectNodes(node.props.children, out);
  }
  return out;
}

function textOf(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && node.props) {
    return [
      textOf(node.props.title),
      textOf(node.props.subtitle),
      textOf(node.props.description),
      textOf(node.props.action),
      textOf(node.props.footer),
      textOf(node.props.children),
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (typeof node === "object" && "children" in node) return textOf(node.children);
  return "";
}

function mountView(viewPath, exportName, initialProps, locale = "fr") {
  const file = new URL(`../src/${viewPath}.tsx`, import.meta.url);
  const require = createRequire(file);
  const compiled = getCompiled(viewPath);

  const slots = [];
  const effectEntries = [];
  const pendingEffects = [];
  let cursorIdx = 0;
  let props = { ...initialProps };
  const toasts = { success: [], error: [], info: [] };

  const depsChanged = (prev, next) =>
    !prev || !next || prev.length !== next.length || next.some((v, i) => !Object.is(v, prev[i]));

  function useState(initial) {
    const k = cursorIdx++;
    if (!(k in slots)) slots[k] = typeof initial === "function" ? initial() : initial;
    return [
      slots[k],
      (next) => {
        slots[k] = typeof next === "function" ? next(slots[k]) : next;
      },
    ];
  }
  function useRef(initial) {
    const k = cursorIdx++;
    if (!(k in slots)) slots[k] = { current: initial };
    return slots[k];
  }
  function useCallback(fn, deps) {
    const k = cursorIdx++;
    const prev = slots[k];
    if (!prev || depsChanged(prev.deps, deps)) slots[k] = { fn, deps };
    return slots[k].fn;
  }
  function useMemo(fn, deps) {
    const k = cursorIdx++;
    const prev = slots[k];
    if (!prev || !deps || depsChanged(prev.deps, deps)) slots[k] = { value: fn(), deps };
    return slots[k].value;
  }
  function useEffect(fn, deps) {
    const k = cursorIdx++;
    const prev = effectEntries[k];
    if (!prev || depsChanged(prev.deps, deps)) {
      pendingEffects.push({ k, fn, deps });
    }
  }

  const labels = { locale, t: (key) => I18N_MESSAGES[locale][key] ?? key };
  const exportsObj = {};
  compiled(exportsObj, (spec) => {
    if (spec === "react") {
      return {
        useState,
        useRef,
        useCallback,
        useMemo,
        useEffect,
        memo: (f) => f,
        lazy: (loader) => {
          const LazyComp = (p) => p;
          LazyComp.__loader = loader;
          return LazyComp;
        },
        Suspense: ({ children }) => children,
      };
    }
    if (spec === "lucide-react" || spec === "recharts") return new Proxy({}, { get: (_, k) => String(k) });
    if (spec.endsWith("i18n/index.tsx")) return { useI18n: () => labels };
    if (spec.endsWith("Toast.tsx")) {
      return {
        useToast: () => ({
          success: (m) => toasts.success.push(m),
          error: (m) => toasts.error.push(m),
          info: (m) => toasts.info.push(m),
        }),
      };
    }
    if (spec.endsWith(".tsx")) return new Proxy({}, { get: (_, k) => String(k) });
    return require(spec);
  });

  let lastTree = null;
  let lastNodes = [];

  function render(nextProps) {
    if (nextProps) props = { ...props, ...nextProps };
    cursorIdx = 0;
    lastTree = exportsObj[exportName](props);
    lastNodes = collectNodes(lastTree);
    for (const eff of pendingEffects.splice(0)) {
      const prev = effectEntries[eff.k];
      if (prev?.cleanup) prev.cleanup();
      const cleanup = eff.fn();
      effectEntries[eff.k] = { deps: eff.deps, cleanup: typeof cleanup === "function" ? cleanup : null };
    }
    return lastNodes;
  }

  async function settle(rounds = 3) {
    for (let i = 0; i < rounds; i += 1) {
      await setImmediate();
      render();
    }
    return lastNodes;
  }

  function close() {
    for (const entry of effectEntries) {
      if (entry?.cleanup) entry.cleanup();
    }
    effectEntries.length = 0;
  }

  const handle = {
    render,
    settle,
    close,
    toasts,
    t: labels.t,
    get nodes() {
      return lastNodes;
    },
    get text() {
      return textOf(lastTree);
    },
    get(id) {
      return lastNodes.find((n) => n["data-testid"] === id || n.dataTestId === id || n.id === id);
    },
    all(id) {
      return lastNodes.filter((n) => n["data-testid"] === id || n.dataTestId === id);
    },
  };
  _open.push(handle);
  return handle;
}

function withFakeBrowser(initialPath = "/", fn) {
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const winListeners = new Map();
  const docListeners = new Map();
  const historyStack = [{ state: null, url: initialPath }];
  let historyIdx = 0;

  const parseUrl = (url) => {
    const u = new URL(url, "https://ai-guard.local");
    return { pathname: u.pathname, search: u.search, hash: u.hash };
  };

  const syncLoc = () => {
    const parsed = parseUrl(historyStack[historyIdx].url);
    fakeWindow.location.pathname = parsed.pathname;
    fakeWindow.location.search = parsed.search;
    fakeWindow.location.hash = parsed.hash;
  };

  const fakeWindow = {
    location: { protocol: "https:", pathname: "/", search: "", hash: "" },
    history: {
      get state() {
        return historyStack[historyIdx].state;
      },
      pushState(state, _title, url) {
        historyStack.splice(historyIdx + 1);
        historyStack.push({ state, url: String(url) });
        historyIdx = historyStack.length - 1;
        syncLoc();
      },
      replaceState(state, _title, url) {
        historyStack[historyIdx] = { state, url: String(url) };
        syncLoc();
      },
      back() {
        if (historyIdx > 0) {
          historyIdx -= 1;
          syncLoc();
          for (const cb of winListeners.get("popstate") ?? []) {
            cb({ type: "popstate", state: historyStack[historyIdx].state });
          }
        }
      },
    },
    addEventListener(type, cb) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(cb);
    },
    removeEventListener(type, cb) {
      winListeners.get(type)?.delete(cb);
    },
    dispatchEvent(ev) {
      for (const cb of winListeners.get(ev.type) ?? []) cb(ev);
    },
  };
  syncLoc();

  const fakeDocument = {
    visibilityState: "visible",
    activeElement: null,
    body: {},
    addEventListener(type, cb) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(cb);
    },
    removeEventListener(type, cb) {
      docListeners.get(type)?.delete(cb);
    },
    dispatchEvent(ev) {
      for (const cb of docListeners.get(ev.type) ?? []) cb(ev);
    },
  };

  globalThis.window = fakeWindow;
  globalThis.document = fakeDocument;

  const restore = () => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  };
  return Promise.resolve()
    .then(() => fn({ window: fakeWindow, document: fakeDocument, historyStack, getIndex: () => historyIdx }))
    .finally(restore);
}

function makeApproval(overrides = {}) {
  return {
    approval_id: "appr-1",
    evaluation_id: "eval-1",
    action_label: "Action project",
    action_summary: "Action git_remote (git.push) vers origin/main",
    requester_display_name: "Alice Martin",
    target_scope_label: "project:alpha",
    reason_code: "REQUIRE_APPROVAL",
    reason_message: "Sensible",
    policy_version: "v1",
    status: "pending",
    requested_at: "2026-12-20T10:00:00Z",
    expires_at: "2026-12-20T12:00:00Z",
    intent_digest: "sha256:" + "a".repeat(64),
    audit_hash: "sha256:" + "b".repeat(64),
    can_decide: true,
    ...overrides,
  };
}

function makeApprovalPage(items, malformed_count = 0, extra = {}) {
  return {
    version: 1,
    evaluated_at: "2026-12-20T10:05:00Z",
    items,
    malformed_count,
    read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: "2026-12-20T10:05:00Z" },
    ...extra,
  };
}

function makeWorkspace(overrides = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const id = overrides.workspace_id ?? uuid;
  return {
    schema_version: "aifm.persistent-workspace.v1",
    workspace_id: id,
    installation_id: secondUuid,
    tenant_id: thirdUuid,
    owner_principal_id: "local:inst:user-1",
    owner_display_name: "Alice Martin",
    label: "Atelier Alpha",
    state: "RUNNING",
    generation: 2,
    runtime_kind: "kubernetes",
    image_digest: "sha256:" + "a".repeat(64),
    image_ref: "unleash:latest",
    volume_name: "vol-1",
    workload_name: "wl-1",
    ui_base_path: `/ui-proxy/workspaces/${id}`,
    ui_origin: "https://ws-ai-guard.qa.k8s.home.arpa",
    resources: { cpu_millicores: 2000, memory_mib: 2048, storage_gib: 10, storage_mib: 512, pids_limit: 256 },
    idle_sleep_secs: 1800,
    ttl_secs: 86400,
    storage_bytes_used: 32 * 1024 * 1024,
    created_at: nowSec - 7200,
    updated_at: nowSec - 600,
    last_active_at: nowSec - 300,
    expires_at: nowSec + 86400,
    ...overrides,
  };
}

function makeEphemeral(overrides = {}) {
  return {
    operation_id: opUuidA,
    mission_id: uuid,
    workflow: "aifm-ephemeral-unleash",
    profile: "k8s-restricted",
    display_status: "RUNNING",
    raw_state: "pod_observed",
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
    residual_pods: 0,
    terminal: false,
    cleanup_confirmed: false,
    resources_absent: false,
    quota_held: true,
    created_at: 1770000000,
    observed_at: 1770000100,
    expires_at: 1770003600,
    job_name: "job-aaaaaa",
    ...overrides,
  };
}

function makeAdminCtx(caps = ["read_metadata", "read_tenant_metadata", "manage_memberships", "stop_session"], ops = {}) {
  return {
    ...context("a".repeat(64), "administration"),
    capabilities: caps,
    operations: catalogue({
      resources_read: ["granted", "organization", "available"],
      memberships_manage: ["granted", "organization", "available"],
      ...ops,
    }),
  };
}

function makePersonalCtx(ops = {}, caps = ["read_metadata", "stop_session"]) {
  return {
    ...context("b".repeat(64), "personal"),
    capabilities: caps,
    operations: catalogue(ops),
  };
}

// ---------------------------------------------------------------------------
// 1. R2-V1-AUI-1558 (P1): ApprovalsView preserves pendingDecisionOpRef across transient load() error
// ---------------------------------------------------------------------------
test("R2-V1-AUI-1558: ApprovalsView preserves operation_id across transient load() error and resets only on confirmation or voluntary close", async () => {
  const calls = [];
  let failLoad = false;
  let decideCount = 0;
  const api = {
    pendingApprovals: async () => {
      if (failLoad) throw new Error("Transient 503 during refresh");
      return makeApprovalPage([makeApproval({ approval_id: "appr-1558" })]);
    },
    decideApproval: async (id, req) => {
      calls.push({ id, ...req });
      decideCount += 1;
      if (decideCount === 1) throw new DOMException("Timed out", "TimeoutError");
      return {
        version: 1,
        approval_id: id,
        decision: req.decision,
        decided_at: "2026-12-29T10:00:00Z",
        audit_event_id: secondUuid,
        audit_hash: "sha256:" + "d".repeat(64),
      };
    },
  };

  const ui = mountView("views/ApprovalsView", "ApprovalsView", { api, refreshSignal: 0 }, "fr");
  ui.render();
  await ui.settle();

  ui.get("approval-approve-btn").onClick();
  ui.render();
  ui.get("approval-reason-input").onChange({ target: { value: "Validation urgente" } });
  ui.render();

  // First attempt times out -> uncertain outcome
  await ui.get("approval-confirm-dialog").onConfirm();
  await ui.settle();
  assert.equal(calls.length, 1);

  // Trigger a transient load() failure (refreshSignal bump) -> must NOT wipe pendingDecisionOpRef
  failLoad = true;
  ui.render({ refreshSignal: 1 });
  await ui.settle();

  // Recover list load -> reopen same approval + same reason -> MUST reuse exact same operation_id
  failLoad = false;
  ui.render({ refreshSignal: 2 });
  await ui.settle();

  ui.get("approval-approve-btn").onClick();
  ui.render();
  ui.get("approval-reason-input").onChange({ target: { value: "Validation urgente" } });
  ui.render();
  await ui.get("approval-confirm-dialog").onConfirm();
  await ui.settle();

  assert.equal(calls.length, 2);
  assert.equal(
    calls[1].operation_id,
    calls[0].operation_id,
    "R2-V1-AUI-1558: transient load() error must not erase pendingDecisionOpRef operation_id",
  );
});

// ---------------------------------------------------------------------------
// 2. R2-V1-AUI-1560 (P1): ApprovalsView propagates null & error: true (never 0) on load() catch
// ---------------------------------------------------------------------------
test("R2-V1-AUI-1560: ApprovalsView propagates count: null and error: true instead of 0 on load() failure", async () => {
  const counts = [];
  const states = [];
  const api = {
    pendingApprovals: async () => {
      throw new HumanApiError(503, "audit_unavailable", "Service indisponible", "retry");
    },
  };
  const ui = mountView(
    "views/ApprovalsView",
    "ApprovalsView",
    {
      api,
      refreshSignal: 0,
      onCountChange: (c) => counts.push(c),
      onApprovalsStateChange: (s) => states.push(s),
    },
    "fr",
  );
  ui.render();
  await ui.settle();

  assert.equal(counts.at(-1), null, "R2-V1-AUI-1560: onCountChange must receive null, never 0");
  assert.deepEqual(
    states.at(-1),
    { count: null, malformedCount: 0, error: true },
    "R2-V1-AUI-1560: onApprovalsStateChange must propagate { count: null, malformedCount: 0, error: true }",
  );
});

// ---------------------------------------------------------------------------
// 3. R2-V1-AUI-1727 (P1): Refused/cleaned sandbox never marks RUNNING as completed
// ---------------------------------------------------------------------------
test("R2-V1-AUI-1727: ephemeralSandboxStageStates marks RUNNING as skipped for a sandbox refused before starting", () => {
  const refusedDestroyed = makeEphemeral({
    display_status: "DESTROYED",
    raw_state: "refused",
    terminal: true,
    cleanup_confirmed: true,
    resources_absent: true,
    residual_pods: 0,
    pod_name: undefined,
    pod_uid: undefined,
    previous_pod_uid: undefined,
    resumed_from_operation_id: undefined,
  });

  const progress = ephemeralSandboxStageStates(refusedDestroyed);
  const runningStage = progress.stages.find((s) => s.stage === "RUNNING");
  assert.equal(
    runningStage?.state,
    "skipped",
    "R2-V1-AUI-1727: RUNNING must be marked skipped when sandbox was refused before starting",
  );
  assert.equal(progress.totalApplicableSteps, 3);
  assert.equal(progress.currentStepNumber, 3);
  assert.equal(progress.percent, 100);
});

// ---------------------------------------------------------------------------
// 4. R2-VIS-B-004 (P1): WorkspacesView search input keeps pl-9 and avoids .ovpt-input padding collision
// ---------------------------------------------------------------------------
test("R2-VIS-B-004: WorkspacesView fleet search input aligns with /audit using pl-9 without .ovpt-input collision", async () => {
  const api = { listPersistentWorkspaces: async () => [makeWorkspace()] };
  const ui = mountView(
    "views/WorkspacesView",
    "WorkspacesView",
    {
      api,
      context: makeAdminCtx(),
      capabilities: null,
      principal,
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  ui.render();
  await ui.settle();

  const searchInput = ui.nodes.find((n) => n.tag === "input" && n.type === "search");
  assert.ok(searchInput, "search input must be rendered");
  assert.match(searchInput.className ?? "", /\bpl-9\b/, "must preserve pl-9 icon clearance");
  assert.doesNotMatch(
    searchInput.className ?? "",
    /\bovpt-input\b/,
    "R2-VIS-B-004: must align with /audit input styling instead of unlayered .ovpt-input padding-inline override",
  );
});

// ---------------------------------------------------------------------------
// 5. R2-VIS-B-010 (P2): Single H1 when SessionsView embedded, no duplicate Unleash table, consolidated actions, KPI4 & Validations
// ---------------------------------------------------------------------------
test("R2-VIS-B-010: embedded SessionsView uses h2 without duplicate Unleash table, WorkspacesView consolidates Inspect/Sync/EmergencyStop, EphemeralSandboxesPanel uses Nettoyages à confirmer & Validations", async () => {
  // Part A: WorkspacesView admin tab 1 exposes Inspecter, Sync AIFM, and Arrêt d'urgence
  const ws = makeWorkspace({ workspace_id: uuid, label: "Atelier Ops", state: "RUNNING" });
  let killedCalls = [];
  const api = {
    listPersistentWorkspaces: async () => [ws],
    killPersistentWorkspace: async (id, reason, removeVol) => {
      killedCalls.push({ id, reason, removeVol });
      return { workspace_id: id, ui_sessions_revoked: 1, volume_removed: false };
    },
  };
  const wsUi = mountView(
    "views/WorkspacesView",
    "WorkspacesView",
    {
      api,
      context: makeAdminCtx(),
      capabilities: null,
      principal,
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  wsUi.render();
  await wsUi.settle();

  assert.equal(wsUi.nodes.filter((n) => n.tag === "h1").length, 1, "WorkspacesView has exactly one h1");
  assert.ok(wsUi.get(`workspace-row-inspect-${uuid}`), "Tab 1 consolidates Inspecter action");
  assert.ok(wsUi.get(`workspace-row-sync-${uuid}`), "Tab 1 keeps Sync AIFM action");
  assert.ok(wsUi.get(`workspace-row-kill-${uuid}`), "Tab 1 consolidates Arrêt d'urgence action");

  // Part B: Embedded SessionsView renders h2 (0 h1) and omits duplicated Persistent Unleash Workspaces card
  const sessionsApi = {
    resources: async () => ({ items: [], next_cursor: null }),
    listPersistentWorkspaces: async () => [ws],
    persistentSessions: async () => [],
    sessionConversation: async (id) => ({ session_id: id, input_epoch: 1, status: "active", messages: [] }),
    sessionTargets: async () => ({ items: [], next_cursor: null }),
  };
  const embSessions = mountView(
    "views/SessionsView",
    "SessionsView",
    {
      api: sessionsApi,
      context: makeAdminCtx(),
      capabilities: { features: { aifm_mode2_enabled: true, persistent_sessions_enabled: true } },
      principal,
      refreshSignal: 0,
      embedded: true,
    },
    "fr",
  );
  embSessions.render();
  await embSessions.settle();

  assert.equal(embSessions.nodes.filter((n) => n.tag === "h1").length, 0, "embedded SessionsView must NOT render an h1");
  assert.ok(embSessions.nodes.some((n) => n.tag === "h2"), "embedded SessionsView renders h2 heading");
  assert.equal(
    embSessions.get("persistent-unleash-workspaces-card"),
    undefined,
    "embedded SessionsView must NOT duplicate Persistent Unleash Workspaces table",
  );
  assert.equal(
    embSessions.get("sessions-family-tab-workspaces"),
    undefined,
    "embedded SessionsView must NOT offer a duplicate Unleash workspaces sub-tab",
  );

  // Part C: EphemeralSandboxesPanel KPI 4 = "Nettoyages à confirmer" and filter = "Validations"
  const eph = mountView(
    "components/EphemeralSandboxesPanel",
    "EphemeralSandboxesPanel",
    {
      data: {
        schema_version: "ai-guard.ephemeral-sandboxes.v1",
        enabled: true,
        active_count: 1,
        awaiting_approval_count: 0,
        destroyed_count: 0,
        residual_pods_total: 0,
        items: [makeEphemeral()],
      },
      loading: false,
      readFailed: false,
      canStop: true,
      busyIds: new Set(),
      locale: "fr",
      onRefresh() {},
      onKill: async () => true,
    },
    "fr",
  );
  eph.render();
  assert.equal(textOf(eph.get("ephemeral-kpi-residual-label")).trim(), "Nettoyages à confirmer");
  assert.match(textOf(eph.get("ephemeral-filter-awaiting")), /^Validations\s*\(0\)$/);
});

// ---------------------------------------------------------------------------
// 6. R2-VIS-B-012 (P2 — Volet WorkspacesView): No triple repetition & clean capabilities copy at t=0
// ---------------------------------------------------------------------------
test("R2-VIS-B-012: personal WorkspacesView t=0 removes triple 'Mon espace Unleash' repetition and avoids /workspace/work, worker, tenants jargon", async () => {
  const api = { listPersistentWorkspaces: async () => [] };
  const ui = mountView(
    "views/WorkspacesView",
    "WorkspacesView",
    {
      api,
      context: makePersonalCtx({ resources_read: ["granted", "own_and_shared", "available"] }),
      capabilities: { features: { aifm_mode2_enabled: true } },
      aifmMode2Enabled: true,
      principal,
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  ui.render();
  await ui.settle();

  const fullText = ui.text;
  const unleashMatches = fullText.match(/Mon espace Unleash/gi) ?? [];
  assert.ok(unleashMatches.length <= 1, `Expected <= 1 occurrence of 'Mon espace Unleash', found ${unleashMatches.length}`);
  const emptyCardText = textOf(ui.get("user-workspace-empty"));
  assert.doesNotMatch(emptyCardText, /\/workspace\/work|\bworker\b|\btenants\b/i);
});

// ---------------------------------------------------------------------------
// 7. R2-AIG-018 (P2): Personal t=0 welcome banner in 2 business sentences + prominent CTA
// ---------------------------------------------------------------------------
test("R2-AIG-018: personal WorkspacesView t=0 displays a 2-sentence welcome banner explaining AI-Guard protection and prominent CTA", async () => {
  const api = { listPersistentWorkspaces: async () => [] };
  const ui = mountView(
    "views/WorkspacesView",
    "WorkspacesView",
    {
      api,
      context: makePersonalCtx({}),
      capabilities: { features: { aifm_mode2_enabled: true } },
      aifmMode2Enabled: true,
      principal,
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  ui.render();
  await ui.settle();

  const banner = ui.get("personal-welcome-banner");
  assert.ok(banner, "R2-AIG-018: personal-welcome-banner must render in personal mode");
  const bannerText = textOf(banner);
  assert.match(bannerText, /AI-Guard/i, "banner explains why the workspace passes through AI-Guard");
  assert.match(bannerText, /protég|protèg|isol|sécur/i, "banner explains what AI-Guard protects");
  const cta = ui.get("workspace-create-open-unleash-btn");
  assert.ok(cta, "prominent primary CTA must be rendered");
  assert.equal(cta.variant, "primary");
});

// ---------------------------------------------------------------------------
// 8. R2-AIG-022 (P3): Personal t=0 empty state uses business FR (3 benefits, zero Runtime/Egress/GuardPort)
// ---------------------------------------------------------------------------
test("R2-AIG-022: personal WorkspacesView t=0 empty state centers on 'Ouvrir mon atelier sécurisé' with 3 clear benefits and zero infra jargon", async () => {
  const api = { listPersistentWorkspaces: async () => [] };
  const ui = mountView(
    "views/WorkspacesView",
    "WorkspacesView",
    {
      api,
      context: makePersonalCtx({}),
      capabilities: { features: { aifm_mode2_enabled: true } },
      aifmMode2Enabled: true,
      principal,
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  ui.render();
  await ui.settle();

  const cta = ui.get("workspace-create-open-unleash-btn");
  assert.match(textOf(cta), /Ouvrir mon atelier sécurisé/i);
  const emptyText = textOf(ui.get("user-workspace-empty"));
  assert.doesNotMatch(emptyText, /\bRuntime\b|\bEgress\b|\bGuardPort\b/i);
  assert.match(emptyText, /Fichiers conservés/i);
  assert.match(emptyText, /Accès contrôlés/i);
  assert.match(emptyText, /Modèles validés par votre organisation/i);
});

// ---------------------------------------------------------------------------
// 9. R2-V1-AUI-1598 (P2): Admin SessionsView separates 4 heterogeneous families into dedicated sub-tabs
// ---------------------------------------------------------------------------
test("R2-V1-AUI-1598: administration SessionsView separates heterogeneous families into dedicated sub-tabs with one clear view at a time", async () => {
  const ws = makeWorkspace();
  const api = {
    resources: async () => ({ items: [], next_cursor: null }),
    listPersistentWorkspaces: async () => [ws],
    listEphemeralSandboxes: async () => ({
      schema_version: "ai-guard.ephemeral-sandboxes.v1",
      enabled: true,
      active_count: 1,
      awaiting_approval_count: 0,
      destroyed_count: 0,
      residual_pods_total: 0,
      items: [makeEphemeral()],
    }),
    persistentSessions: async () => [],
    sessionConversation: async (id) => ({ session_id: id, input_epoch: 1, status: "active", messages: [] }),
    sessionTargets: async () => ({ items: [], next_cursor: null }),
  };

  const ui = mountView(
    "views/SessionsView",
    "SessionsView",
    {
      api,
      context: makeAdminCtx(),
      capabilities: { features: { aifm_mode2_enabled: true, persistent_sessions_enabled: true } },
      principal,
      refreshSignal: 0,
      embedded: false,
    },
    "fr",
  );
  ui.render();
  await ui.settle();

  assert.ok(ui.get("sessions-admin-family-tabs"), "admin sub-tabs bar must be present");
  assert.ok(ui.get("sessions-family-tab-ephemeral"), "ephemeral family sub-tab present");
  assert.ok(ui.get("sessions-family-tab-workspaces"), "workspaces family sub-tab present when standalone");
  assert.ok(ui.get("sessions-family-tab-isolated"), "isolated sessions family sub-tab present");
  assert.ok(ui.get("sessions-family-tab-nominative"), "nominative family sub-tab present");

  // Default sub-tab shows ephemeral sandboxes only (not all 4 families stacked)
  assert.equal(ui.get("persistent-unleash-workspaces-card"), undefined);
  assert.equal(ui.get("persistent-sessions-section"), undefined);

  // Switch to workspaces sub-tab -> shows workspaces, hides isolated
  ui.get("sessions-family-tab-workspaces").onClick();
  ui.render();
  assert.ok(ui.get("persistent-unleash-workspaces-card"));
  assert.equal(ui.get("persistent-sessions-section"), undefined);

  // Switch to isolated sub-tab -> shows isolated sessions
  ui.get("sessions-family-tab-isolated").onClick();
  ui.render();
  assert.ok(ui.get("persistent-sessions-section"));
  assert.equal(ui.get("persistent-unleash-workspaces-card"), undefined);
});

// ---------------------------------------------------------------------------
// 10. R2-V1-AUI-1620 (P2): Timer effect includes nowMs to reschedule second deadline (prepare -> conversation)
// ---------------------------------------------------------------------------
test("R2-V1-AUI-1620: SessionsView expiration timer reschedules the second deadline (conversation after prepare) via nowMs dependency", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const scheduled = [];
  let fakeNow = Date.parse("2026-12-29T12:00:00.000Z");
  const realDateNow = Date.now;
  Date.now = () => fakeNow;
  globalThis.setTimeout = (fn, delay) => {
    const entry = { fn, delay, cleared: false };
    scheduled.push(entry);
    return entry;
  };
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.clearTimeout = (handle) => {
    if (handle && typeof handle === "object") handle.cleared = true;
  };

  try {
    const prepExpires = new Date(fakeNow + 2_000).toISOString();
    const convExpires = new Date(fakeNow + 6_000).toISOString();
    const allowed = ["granted", "own_and_shared", "available"];
    const api = {
      resources: async () => ({ items: [resource(uuid)] }),
      listPersistentWorkspaces: async () => [],
      sessionTargets: async () => ({ items: [{ launch_target_id: uuid, revision: "1", display_name: "Target A" }] }),
      sessionPrepare: async (req) => ({
        ...req,
        target_revision: "1",
        input_hash: "a".repeat(64),
        audit_hash: "b".repeat(64),
        preparation_id: secondUuid,
        expires_at: prepExpires,
      }),
      sessionConversation: async (id) => ({
        session_id: id,
        input_epoch: 1,
        status: "active",
        expires_at: convExpires,
        messages: [],
      }),
    };
    const ui = mountView(
      "views/SessionsView",
      "SessionsView",
      {
        api,
        context: makePersonalCtx({
          session_message_send: allowed,
          session_launch_prepare: allowed,
          session_launch: allowed,
        }),
        capabilities: { features: {} },
        principal,
        refreshSignal: 0,
      },
      "fr",
    );
    ui.render();
    await ui.settle();

    // Prepare so both prepareReceipt (T+2s) and conversation (T+6s) deadlines exist
    ui.get("session-target-combobox").onChange(uuid);
    ui.render();
    await ui.get("session-prepare-btn").onClick();
    await ui.settle();

    const firstDeadlineTimer = scheduled.filter((t) => !t.cleared && t.delay >= 1900 && t.delay <= 2100).at(-1);
    assert.ok(firstDeadlineTimer, "first deadline timer (prepareReceipt at T+2s) must be scheduled");

    // Advance past first deadline and fire timer -> MUST schedule second timer for conversation (T+6s)
    fakeNow += 2_050;
    firstDeadlineTimer.fn();
    ui.render();

    const secondDeadlineTimer = scheduled.filter((t) => !t.cleared && t.delay >= 3900 && t.delay <= 4100).at(-1);
    assert.ok(
      secondDeadlineTimer,
      "R2-V1-AUI-1620: after first deadline fires, second timer for conversation expiry must be scheduled automatically",
    );

    // Advance past second deadline and fire timer -> send button must disable
    fakeNow += 4_050;
    secondDeadlineTimer.fn();
    ui.render();
    assert.equal(ui.get("session-send-instruction-btn")?.disabled, true);
  } finally {
    Date.now = realDateNow;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
});

// ---------------------------------------------------------------------------
// 11. R2-V1-AUI-1718 (P2): UsageView mobile first-cell data-label localized (Exécution / Execution, never Worker)
// ---------------------------------------------------------------------------
test("R2-V1-AUI-1718: UsageView sets data-label='Exécution' in FR and 'Execution' in EN instead of hardcoded 'Worker'", async () => {
  const ctx = { ...context("c".repeat(64), "administration"), operations: workerOperations() };
  const alloc = {
    attempt_id: secondUuid,
    worker_id: uuid,
    terminal_observation_id: thirdUuid,
    started_at: "2026-12-20T10:00:00.000000000Z",
    finished_at: "2026-12-20T10:00:05.000000000Z",
    duration_ns: "5000000000",
    cpu_millicore_nanoseconds: "1000000000000",
    memory_byte_nanoseconds: "1073741824000000000",
    method_version: 1,
    billable: false,
    source: {
      authority_id: uuid,
      runtime_kind: "podman",
      container_id: "a".repeat(64),
      spec_hash: "b".repeat(64),
      provenance: "observed",
    },
  };
  const api = {
    quota: async () => quotaBody(ctx.id),
    usage: async () =>
      parseUsagePage(
        {
          version: 1,
          context_id: ctx.id,
          authorization_version: ctx.authorization_version,
          source: "tenant_terminal_allocations",
          method_version: 1,
          billable: false,
          evaluated_at: "2026-12-20T10:01:00.000000000Z",
          items: [alloc],
          has_more: false,
          next_cursor: null,
          read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: "2026-12-20T10:01:00.000000000Z" },
        },
        { contextId: ctx.id, authorizationVersion: ctx.authorization_version },
        50,
      ),
  };

  for (const [locale, expected] of [
    ["fr", "Exécution"],
    ["en", "Execution"],
  ]) {
    const ui = shallowView("views/UsageView", "UsageView", { api, context: ctx, refreshSignal: 0 }, locale);
    _open.push(ui);
    ui.render();
    const nodes = await ui.settle();
    assert.ok(
      nodes.some((n) => n.tag === "td" && n["data-label"] === expected),
      `R2-V1-AUI-1718: expected data-label="${expected}" in ${locale}`,
    );
    assert.equal(
      nodes.some((n) => n.tag === "td" && n["data-label"] === "Worker"),
      false,
      "R2-V1-AUI-1718: hardcoded data-label='Worker' must not exist",
    );
  }
});

// ---------------------------------------------------------------------------
// 12. R2-V1-AUI-1721 (P3): UsageView technical proof drawer labels localized in FR, kept in EN
// ---------------------------------------------------------------------------
test("R2-V1-AUI-1721: UsageView localizes Worker ID and Attempt ID in French proof drawer while preserving English labels", async () => {
  const ctx = { ...context("c".repeat(64), "administration"), operations: workerOperations() };
  const alloc = {
    attempt_id: secondUuid,
    worker_id: uuid,
    terminal_observation_id: thirdUuid,
    started_at: "2026-12-20T10:00:00.000000000Z",
    finished_at: "2026-12-20T10:00:05.000000000Z",
    duration_ns: "5000000000",
    cpu_millicore_nanoseconds: "1000000000000",
    memory_byte_nanoseconds: "1073741824000000000",
    method_version: 1,
    billable: false,
    source: {
      authority_id: uuid,
      runtime_kind: "podman",
      container_id: "a".repeat(64),
      spec_hash: "b".repeat(64),
      provenance: "observed",
    },
  };
  const api = {
    quota: async () => quotaBody(ctx.id),
    usage: async () =>
      parseUsagePage(
        {
          version: 1,
          context_id: ctx.id,
          authorization_version: ctx.authorization_version,
          source: "tenant_terminal_allocations",
          method_version: 1,
          billable: false,
          evaluated_at: "2026-12-20T10:01:00.000000000Z",
          items: [alloc],
          has_more: false,
          next_cursor: null,
          read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: "2026-12-20T10:01:00.000000000Z" },
        },
        { contextId: ctx.id, authorizationVersion: ctx.authorization_version },
        50,
      ),
  };

  const frUi = shallowView("views/UsageView", "UsageView", { api, context: ctx, refreshSignal: 0 }, "fr");
  _open.push(frUi);
  frUi.render();
  const frNodes = await frUi.settle();
  const frEntries = frNodes.flatMap((n) => (Array.isArray(n.entries) ? n.entries : []));
  assert.ok(frEntries.some((e) => e.label === "Identifiant d’exécution (worker)" && e.value === uuid));
  assert.ok(frEntries.some((e) => e.label === "Identifiant de tentative" && e.value === secondUuid));
  assert.equal(frEntries.some((e) => e.label === "Worker ID" || e.label === "Attempt ID"), false);

  const enUi = shallowView("views/UsageView", "UsageView", { api, context: ctx, refreshSignal: 0 }, "en");
  _open.push(enUi);
  enUi.render();
  const enNodes = await enUi.settle();
  const enEntries = enNodes.flatMap((n) => (Array.isArray(n.entries) ? n.entries : []));
  assert.ok(enEntries.some((e) => e.label === "Worker ID" && e.value === uuid));
  assert.ok(enEntries.some((e) => e.label === "Attempt ID" && e.value === secondUuid));
});

// ---------------------------------------------------------------------------
// 13. R2-V1-AUI-1732 (P2): EphemeralSandboxesPanel full French localization (zero Sandboxes/Non-root in FR)
// ---------------------------------------------------------------------------
test("R2-V1-AUI-1732: EphemeralSandboxesPanel localizes all French labels without Sandboxes Éphémères, Sandboxes actives, or Non-root", () => {
  const sb = makeEphemeral({
    display_status: "DESTROYED",
    terminal: true,
    cleanup_confirmed: true,
    resources_absent: true,
    residual_pods: 0,
    pod_uid: "pod-uid-1",
  });
  const ui = mountView(
    "components/EphemeralSandboxesPanel",
    "EphemeralSandboxesPanel",
    {
      data: {
        schema_version: "ai-guard.ephemeral-sandboxes.v1",
        enabled: true,
        active_count: 0,
        awaiting_approval_count: 0,
        destroyed_count: 1,
        residual_pods_total: 0,
        items: [sb],
      },
      loading: false,
      readFailed: false,
      canStop: true,
      busyIds: new Set(),
      locale: "fr",
      onRefresh() {},
      onKill: async () => true,
    },
    "fr",
  );
  ui.render();

  const text = ui.text;
  assert.match(text, /Environnements isolés éphémères/);
  assert.match(text, /Environnements actifs/);
  assert.match(text, /Dernier signal/);
  assert.match(text, /Sans privilèges administrateur · Système lecture seule/);
  assert.doesNotMatch(text, /Sandboxes Éphémères|Sandboxes actives|Non-root/);

  // Inspect proof drawer also localized
  ui.get("ephemeral-sandbox-inspect-btn").onClick();
  ui.render();
  const drawer = ui.get("ephemeral-sandbox-inspection-drawer");
  assert.ok(drawer.techEntries.some((e) => /agent d’exécution/i.test(e.label)));
});

// ---------------------------------------------------------------------------
// 14. R2-V1-AUI-1590 (P2): Bounded visibilitychange refresh without resetting budget on input_epoch
// ---------------------------------------------------------------------------
test("R2-V1-AUI-1590: SessionsView refreshes active conversation via bounded visibilitychange without resetting budget on input_epoch", async () => {
  await withFakeBrowser("/workspaces?tab=sessions", async ({ document: fakeDoc }) => {
    let convCalls = 0;
    let currentEpoch = 1;
    const allowed = ["granted", "own_and_shared", "available"];
    const api = {
      readBudgetStopped: false,
      resources: async () => ({ items: [resource(uuid)] }),
      listPersistentWorkspaces: async () => [],
      sessionTargets: async () => ({ items: [] }),
      sessionConversation: async (id) => {
        convCalls += 1;
        return { session_id: id, input_epoch: currentEpoch, status: "active", messages: [] };
      },
    };
    const ui = mountView(
      "views/SessionsView",
      "SessionsView",
      {
        api,
        context: makePersonalCtx({ session_message_send: allowed }),
        capabilities: { features: {} },
        principal,
        refreshSignal: 0,
      },
      "fr",
    );
    ui.render();
    await ui.settle();
    const initialCalls = convCalls;

    // Simulate returning to visible tab 6 times while input_epoch churns -> bounded (must NOT refresh endlessly)
    for (let i = 0; i < 6; i += 1) {
      currentEpoch += 1;
      fakeDoc.visibilityState = "hidden";
      fakeDoc.dispatchEvent({ type: "visibilitychange" });
      fakeDoc.visibilityState = "visible";
      fakeDoc.dispatchEvent({ type: "visibilitychange" });
      await ui.settle();
    }

    const delta = convCalls - initialCalls;
    assert.ok(delta >= 1, "R2-V1-AUI-1590: returning to visible tab must trigger conversation refresh");
    assert.ok(
      delta <= 4,
      `R2-V1-AUI-1590: visibilitychange refreshes must remain bounded even when input_epoch changes (got ${delta})`,
    );
  });
});

// ---------------------------------------------------------------------------
// 15. R2-V1-AUI-1605 (P2): Nominative empty guide respects offers.prepare and explains read-only rights otherwise
// ---------------------------------------------------------------------------
test("R2-V1-AUI-1605: SessionsView conditions nominative empty guide on offers.prepare and explains read-only consultation rights otherwise", async () => {
  const api = {
    resources: async () => ({ items: [], next_cursor: null }),
    listPersistentWorkspaces: async () => [],
    sessionTargets: async () => ({ items: [], next_cursor: null }),
    sessionConversation: async (id) => ({ session_id: id, input_epoch: 1, status: "active", messages: [] }),
  };
  const readOnlyCtx = makePersonalCtx({ resources_read: ["granted", "own_and_shared", "available"] }, ["read_metadata"]);

  const ui = mountView(
    "views/SessionsView",
    "SessionsView",
    {
      api,
      context: readOnlyCtx,
      capabilities: { features: {} },
      principal,
      refreshSignal: 0,
    },
    "fr",
  );
  ui.render();
  await ui.settle();

  const guideText = textOf(ui.get("sessions-empty-guide"));
  assert.doesNotMatch(
    guideText,
    /Préparer et vérifier la cible|Lancez une session isolée/i,
    "R2-V1-AUI-1605: read-only guide must not instruct user to prepare or launch a session",
  );
  assert.match(
    guideText,
    /consultation seule/i,
    "R2-V1-AUI-1605: read-only guide must clearly explain consultation-only permissions",
  );
});

// ---------------------------------------------------------------------------
// 16. R2-V1-AUI-1720 (P2): UsageView prioritizes window.history.state.usagePosition on popstate over memorized parent navigation
// ---------------------------------------------------------------------------
test("R2-V1-AUI-1720: UsageView reads window.history.state.usagePosition first on popstate ahead of memorized parent navigation", async () => {
  const cursor = "a".repeat(32);
  const ctx = { ...context("c".repeat(64), "administration"), operations: workerOperations() };
  const contextKey = `${ctx.id}:${ctx.authorization_version ?? ""}`;
  const totals = [1, 2].map((n) => ({
    attempt_id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    worker_id: `00000000-0000-4000-8000-${String(n + 10).padStart(12, "0")}`,
    terminal_observation_id: `00000000-0000-4000-8000-${String(n + 20).padStart(12, "0")}`,
    started_at: "2026-11-21T11:00:00Z",
    finished_at: `2026-11-21T11:00:0${n}Z`,
    duration_ns: String(n * 1_000_000_000),
    cpu_millicore_nanoseconds: String(n * 2_000_000_000_000),
    memory_byte_nanoseconds: String(BigInt(n) * 1_073_741_824_000_000_000n),
    method_version: 1,
    billable: false,
    source: {
      authority_id: uuid,
      runtime_kind: "podman",
      container_id: String(n).repeat(64),
      spec_hash: "e".repeat(64),
      provenance: "observed",
    },
  }));

  await withFakeBrowser("/usage?limit=1", async ({ window: fakeWin }) => {
    const reads = [];
    const api = {
      quota: async () => quotaBody(ctx.id),
      usage: async (start, _signal, limit) => {
        reads.push([start, limit]);
        const first = start === null ? 0 : 1;
        const more = first + limit < totals.length;
        const at = "2026-11-21T12:00:00Z";
        return parseUsagePage(
          {
            version: 1,
            context_id: ctx.id,
            authorization_version: ctx.authorization_version,
            source: "tenant_terminal_allocations",
            method_version: 1,
            billable: false,
            evaluated_at: at,
            items: totals.slice(first, first + limit),
            has_more: more,
            next_cursor: more ? cursor : null,
            read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: at },
          },
          { contextId: ctx.id, authorizationVersion: ctx.authorization_version },
          limit,
        );
      },
    };

    // Parent holds memorized page 2 WITHOUT updating onNavigationChange (stale parent navigation),
    // while browser history entry holds page 1 (limit=1, cursors=[null])
    const staleParentNav = { limit: 1, cursors: [null, cursor] };
    fakeWin.history.replaceState(
      { usagePosition: { contextKey, limit: 1, cursors: [null] } },
      "",
      "/usage?limit=1",
    );
    fakeWin.history.pushState(
      { usagePosition: { contextKey, limit: 1, cursors: [null, cursor] } },
      "",
      "/usage?limit=1",
    );

    const ui = shallowView(
      "views/UsageView",
      "UsageView",
      { api, context: ctx, refreshSignal: 0, navigation: staleParentNav },
      "en",
    );
    _open.push(ui);
    ui.render();
    await ui.settle();

    // Pop back to page 1 -> MUST prioritize history.state.usagePosition over memorized parent navigation
    fakeWin.history.back();
    ui.render();
    await ui.settle();

    assert.deepEqual(
      reads.at(-1),
      [null, 1],
      "R2-V1-AUI-1720: popstate must load page 1 from history.state.usagePosition",
    );
    assert.deepEqual(
      fakeWin.history.state.usagePosition.cursors,
      [null],
      "R2-V1-AUI-1720: history.state.usagePosition must not be overwritten with stale parent navigation",
    );
    assert.match(
      harnessTextOf(ui.render().find((n) => n["data-testid"] === "usage-page-indicator")),
      /1/,
      "R2-V1-AUI-1720: active displayed page must reflect restored history position (Page 1)",
    );
  });
});

// ---------------------------------------------------------------------------
// 17. R2-V1-AUI-1726 (P2): ApprovalsView performs targeted lookup / pagination without losing requestedInspectId
// ---------------------------------------------------------------------------
test("R2-V1-AUI-1726: ApprovalsView resolves requestedInspectId beyond first batch via targeted lookup or explicit pagination notice", async () => {
  // Case A: targeted lookup succeeds when item is outside first loaded page
  await withFakeBrowser("/approvals?inspect=appr-page2", async () => {
    const targetedItem = makeApproval({ approval_id: "appr-page2", action_label: "Mission Ciblée" });
    const lookupIds = [];
    const api = {
      pendingApprovals: async () => makeApprovalPage([makeApproval({ approval_id: "appr-page1" })]),
      pendingApprovalById: async (id) => {
        lookupIds.push(id);
        return id === "appr-page2" ? targetedItem : null;
      },
    };
    const ui = mountView("views/ApprovalsView", "ApprovalsView", { api, refreshSignal: 0 }, "fr");
    ui.render();
    await ui.settle();

    assert.deepEqual(lookupIds, ["appr-page2"], "R2-V1-AUI-1726: must perform targeted lookup when missing from first batch");
    const drawer = ui.get("approval-inspection-drawer");
    assert.equal(drawer?.open, true, "R2-V1-AUI-1726: targeted item must open directly in inspection drawer");
    assert.equal(drawer?.summary?.primaryRefId, "appr-page2");
  });

  // Case B: item not found in first batch and no targeted lookup -> notice names target & offers retry without dropping target
  await withFakeBrowser("/approvals?inspect=appr-beyond", async ({ window: fakeWin }) => {
    const api = {
      pendingApprovals: async () =>
        makeApprovalPage([makeApproval({ approval_id: "appr-1" })], 0, { next_cursor: "cursor-page-2" }),
    };
    const ui = mountView("views/ApprovalsView", "ApprovalsView", { api, refreshSignal: 0 }, "fr");
    ui.render();
    await ui.settle();

    const notice = ui.get("approval-inspect-lookup-notice");
    assert.ok(notice, "notice must remain visible when target is outside current batch");
    assert.match(textOf(notice), /appr-beyond/, "notice must identify the requested approval target");
    assert.ok(
      ui.get("approval-inspect-load-more") || ui.get("approval-inspect-retry"),
      "notice must offer loading next batch or retrying targeted lookup without dropping target",
    );
    assert.ok(fakeWin.location.search.includes("inspect=appr-beyond"));
  });
});

// ---------------------------------------------------------------------------
// 18. R2-AIG-015 (P3): Zero transition-all & GPU-composited scaleX progress bar in EphemeralSandboxesPanel
// ---------------------------------------------------------------------------
test("R2-AIG-015: EphemeralSandboxesPanel uses transition-[transform,background-color,border-color] and scaleX origin-left with zero transition-all across cluster files", () => {
  const clusterFiles = [
    "../src/views/WorkspacesView.tsx",
    "../src/views/SessionsView.tsx",
    "../src/views/ApprovalsView.tsx",
    "../src/views/UsageView.tsx",
    "../src/views/ProvidersAdminView.tsx",
    "../src/components/EphemeralSandboxesPanel.tsx",
    "../src/ephemeral-sandboxes-model.ts",
  ];
  for (const rel of clusterFiles) {
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.doesNotMatch(src, /\btransition-all\b/, `R2-AIG-015: zero transition-all allowed in ${rel}`);
  }

  const ui = mountView(
    "components/EphemeralSandboxesPanel",
    "EphemeralSandboxesPanel",
    {
      data: {
        schema_version: "ai-guard.ephemeral-sandboxes.v1",
        enabled: true,
        active_count: 1,
        awaiting_approval_count: 0,
        destroyed_count: 0,
        residual_pods_total: 1,
        items: [makeEphemeral({ display_status: "RUNNING" })],
      },
      loading: false,
      readFailed: false,
      canStop: false,
      busyIds: new Set(),
      locale: "fr",
      onRefresh() {},
      onKill: async () => true,
    },
    "fr",
  );
  ui.render();
  const fill = ui.get("ephemeral-progress-fill");
  assert.ok(fill, "R2-AIG-015: progress bar fill element must render");
  assert.match(fill.className ?? "", /origin-left/);
  assert.match(fill.className ?? "", /transition-\[transform,background-color,border-color\]/);
  assert.match(fill.className ?? "", /\bscale-x-/);
  assert.equal(fill.style, undefined, "CSP style-src 'self': progress fill must use pure Tailwind scale-x class with zero inline style");
});

// ---------------------------------------------------------------------------
// 19. R2-AIG-017 (P3): Typographic ellipsis … in ProvidersAdminView placeholders (zero ASCII ...)
// ---------------------------------------------------------------------------
test("R2-AIG-017: ProvidersAdminView replaces ASCII ... with typographic … in placeholders", () => {
  const src = readFileSync(new URL("../src/views/ProvidersAdminView.tsx", import.meta.url), "utf8");
  assert.ok(src.includes('placeholder="openbao://secret/ovpt/…"'), "must use typographic ellipsis … in openbao placeholder");
  const placeholderMatches = [...src.matchAll(/placeholder\s*=\s*(?:"([^"]*)"|'([^']*)'|\{[^}]*\})/g)];
  for (const match of placeholderMatches) {
    assert.doesNotMatch(match[0], /\.\.\./, `R2-AIG-017: ASCII '...' found in placeholder: ${match[0]}`);
  }
});

// ---------------------------------------------------------------------------
// 20. R2-V1-AUI-1668 (P2): data-view-heading + tabIndex={-1} on main h1 of every cluster view (except embedded SessionsView)
// ---------------------------------------------------------------------------
test("R2-V1-AUI-1668: main h1 in WorkspacesView, ApprovalsView, UsageView, ProvidersAdminView, and standalone SessionsView carries data-view-heading and tabIndex=-1", async () => {
  const assertMainHeading = (ui, label) => {
    const h1s = ui.nodes.filter((n) => n.tag === "h1");
    assert.equal(h1s.length, 1, `${label}: expected exactly 1 h1`);
    assert.ok("data-view-heading" in h1s[0] && h1s[0]["data-view-heading"] !== false, `${label}: h1 must have data-view-heading`);
    assert.equal(h1s[0].tabIndex, -1, `${label}: h1 must have tabIndex={-1}`);
  };

  // WorkspacesView (admin + personal)
  for (const ctx of [makeAdminCtx(), makePersonalCtx()]) {
    const wsUi = mountView(
      "views/WorkspacesView",
      "WorkspacesView",
      {
        api: { listPersistentWorkspaces: async () => [] },
        context: ctx,
        capabilities: null,
        principal,
        refreshSignal: 0,
        onOpenWorkspaceLaunch() {},
        onOpenWorkspaceDetail() {},
        onBackToWorkspaces() {},
      },
      "fr",
    );
    wsUi.render();
    await wsUi.settle();
    assertMainHeading(wsUi, `WorkspacesView(${ctx.mode})`);
  }

  // ApprovalsView
  const appUi = mountView(
    "views/ApprovalsView",
    "ApprovalsView",
    { api: { pendingApprovals: async () => makeApprovalPage([]) }, refreshSignal: 0 },
    "fr",
  );
  appUi.render();
  await appUi.settle();
  assertMainHeading(appUi, "ApprovalsView");

  // UsageView
  const usageCtx = { ...context("c".repeat(64), "administration"), operations: workerOperations() };
  const usageUi = mountView(
    "views/UsageView",
    "UsageView",
    {
      api: { quota: async () => quotaBody(usageCtx.id), usage: async () => ({ items: [], next_cursor: null }) },
      context: usageCtx,
      refreshSignal: 0,
    },
    "fr",
  );
  usageUi.render();
  await usageUi.settle();
  assertMainHeading(usageUi, "UsageView");

  // ProvidersAdminView
  const provUi = mountView(
    "views/ProvidersAdminView",
    "ProvidersAdminView",
    {
      api: {
        listEnterpriseProviders: async () => ({ items: [], can_manage: true }),
        listEnterpriseModels: async () => ({ items: [], source: "c14_gateway_live" }),
      },
      context: makeAdminCtx(),
      refreshSignal: 0,
    },
    "fr",
  );
  provUi.render();
  await provUi.settle();
  assertMainHeading(provUi, "ProvidersAdminView");

  // Standalone SessionsView -> has h1 with data-view-heading & tabIndex=-1
  const standaloneSessions = mountView(
    "views/SessionsView",
    "SessionsView",
    {
      api: {
        resources: async () => ({ items: [] }),
        listPersistentWorkspaces: async () => [],
        sessionTargets: async () => ({ items: [] }),
      },
      context: makeAdminCtx(),
      capabilities: { features: {} },
      principal,
      refreshSignal: 0,
    },
    "fr",
  );
  standaloneSessions.render();
  await standaloneSessions.settle();
  assertMainHeading(standaloneSessions, "SessionsView(standalone)");

  // Embedded SessionsView -> NO h1 and NO data-view-heading
  const embeddedSessions = mountView(
    "views/SessionsView",
    "SessionsView",
    {
      api: {
        resources: async () => ({ items: [] }),
        listPersistentWorkspaces: async () => [],
        sessionTargets: async () => ({ items: [] }),
      },
      context: makeAdminCtx(),
      capabilities: { features: {} },
      principal,
      refreshSignal: 0,
      embedded: true,
    },
    "fr",
  );
  embeddedSessions.render();
  await embeddedSessions.settle();
  assert.equal(embeddedSessions.nodes.filter((n) => n.tag === "h1").length, 0, "embedded SessionsView must have 0 h1");
  assert.equal(
    embeddedSessions.nodes.some((n) => "data-view-heading" in n),
    false,
    "embedded SessionsView must not carry data-view-heading",
  );
});
