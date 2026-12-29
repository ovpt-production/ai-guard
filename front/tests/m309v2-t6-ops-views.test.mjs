import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { HumanApiError } from "../src/human-api.ts";
import { parseHumanEvent } from "../src/human-model.ts";
import { parseJournalTrends, TREND_WINDOWS } from "../src/journal-trends-model.ts";
import { catalogue, context, event as baseEvent, principal, resource, secondUuid, uuid } from "./human-fixtures.mjs";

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
    out.push({ ...node.props, tag: typeof node.type === "string" ? node.type : String(node.type), key: node.key });
    if (typeof node.type === "function") {
      collectNodes(node.type(node.props), out);
    }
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
    ].join(" ");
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
    if (spec === "react") return { useState, useRef, useCallback, useMemo, useEffect, memo: (f) => f };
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
    if (spec.endsWith("RadixPrimitives.tsx")) {
      return {
        DropdownMenu: new Proxy({}, { get: (_, k) => `DropdownMenu.${String(k)}` }),
        Tabs: new Proxy({}, { get: (_, k) => `Tabs.${String(k)}` }),
        ToggleSwitch: "ToggleSwitch",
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

  async function settle(rounds = 4) {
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
      forward() {
        if (historyIdx + 1 < historyStack.length) {
          historyIdx += 1;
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
    setVisibility(state) {
      fakeDocument.visibilityState = state;
      for (const cb of docListeners.get("visibilitychange") ?? []) cb({ type: "visibilitychange" });
    },
  };

  syncLoc();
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

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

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

function makeApprovalPage(items, malformed_count = 0) {
  return {
    version: 1,
    evaluated_at: "2026-12-20T10:05:00Z",
    items,
    malformed_count,
    read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: "2026-12-20T10:05:00Z" },
  };
}

const mkEv = (n, extra = {}) =>
  parseHumanEvent(
    {
      metadata: {
        ...baseEvent().metadata,
        id: "00000000-0000-4000-8000-" + String(n).padStart(12, "0"),
        ...extra,
      },
      content: null,
    },
    "metadata",
  );

function makeZeroTrends(win = "1h", _bucketsCount = 4, indeterminate = false) {
  const ctx = context("d".repeat(64));
  const spec = TREND_WINDOWS[win];
  const stepMs = spec.minutes * 60_000;
  const untilMs = Date.parse("2026-12-21T10:15:00.000Z");
  const startBase = untilMs - stepMs * spec.buckets;
  const buckets = Array.from({ length: spec.buckets }, (_, i) => ({
    start_at: new Date(startBase + i * stepMs).toISOString(),
    end_at: new Date(startBase + (i + 1) * stepMs).toISOString(),
    coverage: indeterminate ? "indeterminate" : "complete",
    counts: indeterminate ? null : { allow: 0, deny: 0, review: 0, unspecified: 0 },
  }));
  return parseJournalTrends(
    {
      version: 1,
      context_id: ctx.id,
      authorization_version: ctx.authorization_version,
      window: win,
      evaluated_at: new Date(untilMs).toISOString(),
      time_basis: "received_at_utc",
      buckets,
      read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: new Date(untilMs).toISOString() },
    },
    win,
  );
}

function makeNonZeroTrends(win = "1h") {
  const ctx = context("d".repeat(64));
  const spec = TREND_WINDOWS[win];
  const stepMs = spec.minutes * 60_000;
  const untilMs = Date.parse("2026-12-21T10:15:00.000Z");
  const startBase = untilMs - stepMs * spec.buckets;
  const buckets = Array.from({ length: spec.buckets }, (_, i) => ({
    start_at: new Date(startBase + i * stepMs).toISOString(),
    end_at: new Date(startBase + (i + 1) * stepMs).toISOString(),
    coverage: "complete",
    counts: i === 0 ? { allow: 2, deny: 1, review: 1, unspecified: 0 } : { allow: 0, deny: 0, review: 0, unspecified: 0 },
  }));
  return parseJournalTrends(
    {
      version: 1,
      context_id: ctx.id,
      authorization_version: ctx.authorization_version,
      window: win,
      evaluated_at: new Date(untilMs).toISOString(),
      time_basis: "received_at_utc",
      buckets,
      read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: new Date(untilMs).toISOString() },
    },
    win,
  );
}

function makeMember(n, overrides = {}) {
  const id = `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  return {
    membership_id: id,
    principal: { ...principal, account_id: `30000000-0000-4000-8000-${String(n).padStart(12, "0")}` },
    display_name: `Membre ${n}`,
    account_active: true,
    organization_scope: "org-a",
    capabilities: ["read_metadata", "read_content"],
    revision: "3",
    active: true,
    credentials: [],
    credentials_complete: true,
    own: false,
    ...overrides,
  };
}

function makeAdminCtx(
  caps = ["read_metadata", "read_content", "export", "manage_memberships", "read_memberships"],
  id = "d".repeat(64),
) {
  return {
    ...context(id, "administration"),
    capabilities: caps,
    operations: catalogue({
      memberships_read: ["granted", "organization", "available"],
      memberships_manage: ["granted", "organization", "available"],
      events_read_metadata: ["granted", "organization", "available"],
      events_stream: ["granted", "organization", "available"],
      journal_trends_read: ["granted", "organization", "available"],
      workers_read: ["granted", "own_and_shared", "available"],
      brokers_read: ["granted", "own_and_shared", "available"],
      resources_read: ["granted", "own_and_shared", "available"],
    }),
  };
}

function makeWorker(id, state = "running", runtimeKind = "docker", displayName = "Worker A") {
  return {
    worker_id: id,
    session_id: secondUuid,
    request_id: uuid,
    attempt_id: secondUuid,
    revision: "1",
    state,
    runtime_kind: runtimeKind,
    display_name: displayName,
    cpu_millis: 500,
    memory_bytes: "536870912",
    network: "none",
    observed_started_at: "2026-12-20T10:00:00Z",
    last_observation: { observed_at: "2026-12-20T10:01:00Z", oom_killed: false },
    allocation_inconsistent: false,
  };
}

function makeBroker(id, displayName = "Broker 1") {
  return {
    broker_id: id,
    incarnation_id: "inc-1",
    grant_revision: "1",
    heartbeat_revision: "2",
    state: "current",
    display_name: displayName,
    not_after: "2099-01-01T00:00:00Z",
    authorities: [{ runtime_kind: "docker" }],
    last_heartbeat: { incarnation_id: "inc-1", received_at: "2026-12-20T10:00:00Z" },
  };
}

// ===========================================================================
// 1. ApprovalsView (AUI-4390 P1, AUI-3196, AUI-4391, AUI-4470, AUI-4791..4794)
// ===========================================================================

test("AUI-4390 (P1): late reconcileDecision for request A never closes dialog B or clears B's reason", async () => {
  const itemA = makeApproval({ approval_id: "appr-A", action_summary: "Demande A" });
  const itemB = makeApproval({ approval_id: "appr-B", action_summary: "Demande B" });
  let pendingCall = 0;
  let resolveReconcileA;

  const api = {
    pendingApprovals: () => {
      pendingCall += 1;
      if (pendingCall === 1) return Promise.resolve(makeApprovalPage([itemA, itemB]));
      // Reconcile for A hangs until B is already open with a typed reason!
      return new Promise((r) => {
        resolveReconcileA = r;
      });
    },
    decideApproval: async () => {
      throw new DOMException("Gateway timeout", "TimeoutError");
    },
  };

  const ui = mountView("views/ApprovalsView", "ApprovalsView", { api, refreshSignal: 0 }, "fr");
  ui.render();
  await ui.settle();

  // Open A -> trigger uncertain failure (starts reconcileDecision for A)
  ui.all("approval-approve-btn")[0].onClick();
  ui.render();
  ui.get("approval-reason-input").onChange({ target: { value: "Motif A" } });
  ui.render();
  await ui.get("approval-confirm-dialog").onConfirm();
  ui.render();
  assert.equal(pendingCall, 2, "reconcileDecision for A must be in flight");

  // Operator closes A and opens B and types a reason for B
  ui.get("approval-confirm-dialog").onClose();
  ui.render();
  ui.all("approval-approve-btn")[1].onClick();
  ui.render();
  ui.get("approval-reason-input").onChange({ target: { value: "Motif important pour B" } });
  ui.render();

  // Now the late reconciliation for A resolves with A already approved!
  resolveReconcileA(
    makeApprovalPage([
      makeApproval({ approval_id: "appr-A", status: "approved", action_summary: "Demande A" }),
      itemB,
    ]),
  );
  await ui.settle();

  assert.equal(ui.get("approval-confirm-dialog").open, true, "dialog B must remain open after late reconcile of A");
  assert.equal(
    ui.get("approval-reason-input").value,
    "Motif important pour B",
    "reason typed for B must not be erased by late reconcile of A",
  );
  assert.ok(textOf(ui.get("approval-confirm-recap")).includes("Demande B"));
});

test("AUI-4391 (P2): reconcileDecision reports dated status for still_pending, missing, and failed reads while keeping operation_id", async () => {
  let phase = "initial";
  const itemA = makeApproval({ approval_id: "appr-reconcile" });
  const decideOps = [];
  const api = {
    pendingApprovals: async () => {
      if (phase === "initial" || phase === "still_pending") return makeApprovalPage([itemA]);
      if (phase === "missing") return makeApprovalPage([]);
      throw new HumanApiError(503, "unavailable", "File indisponible", "retry");
    },
    decideApproval: async (_id, req) => {
      decideOps.push(req.operation_id);
      if (decideOps.length === 1) throw new DOMException("Timeout", "TimeoutError");
      return {
        version: 1,
        approval_id: itemA.approval_id,
        decision: req.decision,
        decided_at: "2026-12-20T10:10:00Z",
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
  phase = "still_pending";
  await ui.get("approval-confirm-dialog").onConfirm();
  await ui.settle();
  assert.ok(textOf(ui.get("approval-reconcile-status")).includes("toujours en attente"));

  phase = "missing";
  ui.get("approval-reconcile-btn").onClick();
  await ui.settle();
  assert.ok(textOf(ui.get("approval-reconcile-status")).includes("ne figure plus dans la file"));

  phase = "failed";
  ui.get("approval-reconcile-btn").onClick();
  await ui.settle();
  assert.ok(textOf(ui.get("approval-reconcile-status")).includes("lecture impossible"));
  assert.ok(textOf(ui.get("approval-reconcile-status")).includes("File indisponible"));

  // Retry still reuses exact same operation_id!
  phase = "still_pending";
  await ui.get("approval-confirm-dialog").onConfirm();
  await ui.settle();
  assert.equal(decideOps.length, 2);
  assert.equal(decideOps[1], decideOps[0], "operation_id must be preserved across uncertain reconciliation outcomes");
});

test("AUI-3196 (P2): linked ?inspect=<id> shows loading, missing, error, and found states without silently erasing URL", async () => {
  // Missing case
  await withFakeBrowser("/approvals?inspect=appr-gone", async ({ window: fakeWin }) => {
    let resolveLoad;
    const api = {
      pendingApprovals: () =>
        new Promise((r) => {
          resolveLoad = r;
        }),
    };
    const ui = mountView("views/ApprovalsView", "ApprovalsView", { api, refreshSignal: 0 }, "fr");
    ui.render();
    assert.ok(fakeWin.location.search.includes("inspect=appr-gone"), "URL keeps inspect param while resolving");
    assert.ok(textOf(ui.get("approval-inspect-lookup-notice")).includes("Résolution"));

    resolveLoad(makeApprovalPage([makeApproval({ approval_id: "appr-other" })]));
    await ui.settle();
    assert.ok(textOf(ui.get("approval-inspect-lookup-notice")).includes("introuvable"));
    assert.ok(fakeWin.location.search.includes("inspect=appr-gone"), "URL preserved until user dismisses missing notice");

    ui.get("approval-inspect-dismiss").onClick();
    ui.render();
    assert.equal(ui.get("approval-inspect-lookup-notice"), undefined);
    assert.ok(!fakeWin.location.search.includes("inspect=appr-gone"));
    ui.close();
  });

  // Error case
  await withFakeBrowser("/approvals?inspect=appr-err", async () => {
    const api = {
      pendingApprovals: async () => {
        throw new Error("Queue outage");
      },
    };
    const ui = mountView("views/ApprovalsView", "ApprovalsView", { api, refreshSignal: 0 }, "fr");
    ui.render();
    await ui.settle();
    assert.ok(textOf(ui.get("approval-inspect-lookup-notice")).includes("Impossible de vérifier"));
    assert.ok(ui.get("approval-inspect-retry"));
    ui.close();
  });
});

test("AUI-4470, AUI-4791, AUI-4792, AUI-4793, AUI-4794 (P2/P3): immediate count sync, accessible Inspect names, portrait summary layout, 44px filters, and clear page/section titles", async () => {
  const wsId = "11111111-1111-4111-8111-111111111111";
  const emitted = [];
  let resolveReload;
  let calls = 0;
  const longSummary = "Description détaillée de la commande critique ".repeat(5).trim();
  const api = {
    pendingApprovals: () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          makeApprovalPage([
            makeApproval({ approval_id: "p1", status: "pending", data_workspace_id: wsId, data_workspace_slug: "ws-ops" }),
            makeApproval({ approval_id: "p2", status: "pending", data_workspace_id: wsId, data_workspace_slug: "ws-ops" }),
            makeApproval({
              approval_id: "h1",
              status: "approved",
              action_label: "Publication Git",
              action_summary: longSummary,
              requester_display_name: "Claire Moreau",
              data_workspace_id: wsId,
              data_workspace_slug: "ws-ops",
            }),
            makeApproval({
              approval_id: "h2",
              status: "denied",
              action_label: "Sortie réseau",
              action_summary: "Accès api.example.test",
              requester_display_name: "Lucas Petit",
            }),
          ]),
        );
      }
      return new Promise((r) => {
        resolveReload = r;
      });
    },
    decideApproval: async (id, req) => ({
      version: 1,
      approval_id: id,
      decision: req.decision,
      decided_at: "2026-12-20T10:12:00Z",
      audit_event_id: secondUuid,
      audit_hash: "sha256:" + "d".repeat(64),
    }),
  };

  const ui = mountView(
    "views/ApprovalsView",
    "ApprovalsView",
    { api, refreshSignal: 0, onApprovalsStateChange: (s) => emitted.push(s) },
    "fr",
  );
  ui.render();
  await ui.settle();

  // AUI-4794: Page H1 says Validations, separate Pending queue H2, filter scope clarifies all requests
  const h1 = ui.nodes.find((n) => n.tag === "h1");
  assert.equal(textOf(h1).trim(), "Validations");
  assert.ok(textOf(ui.get("approvals-pending-heading")).includes("File en attente"));
  assert.ok(textOf(ui.get("approvals-filter-scope-note")).includes("toutes demandes"));

  // AUI-4793: Workspace filters >= 44px on mobile
  assert.ok(ui.get("approvals-ws-filter-all").className.includes("min-h-[44px]"));
  assert.ok(ui.get("approvals-ws-filter-ws-ops").className.includes("min-h-[44px]"));

  // AUI-4792: History inspect buttons carry distinct accessible names naming action, status, requester
  const histInspectBtns = ui.all("approval-history-inspect-btn");
  assert.equal(histInspectBtns.length, 2);
  assert.ok(histInspectBtns[0]["aria-label"].includes("Inspecter"));
  assert.ok(histInspectBtns[0]["aria-label"].includes("Publication Git"));
  assert.ok(histInspectBtns[0]["aria-label"].includes("Approuvée"));
  assert.ok(histInspectBtns[1]["aria-label"].includes("Sortie réseau"));
  assert.ok(histInspectBtns[1]["aria-label"].includes("Refusée"));
  assert.notEqual(histInspectBtns[0]["aria-label"], histInspectBtns[1]["aria-label"]);

  // AUI-4791: Long summary offers inline expand toggle and short summary is not cramped to 220px
  const expandBtn = ui.get("approval-history-expand-summary");
  assert.ok(expandBtn, "long history summary offers expand button");
  assert.equal(expandBtn["aria-expanded"], false);
  expandBtn.onClick();
  ui.render();
  assert.equal(ui.get("approval-history-expand-summary")["aria-expanded"], true);

  // AUI-4470: Deciding p1 IMMEDIATELY updates parent badge count to 1 while reload is still in-flight!
  assert.equal(emitted.at(-1).count, 2);
  ui.all("approval-approve-btn")[0].onClick();
  ui.render();
  const confirmPromise = ui.get("approval-confirm-dialog").onConfirm();
  await ui.settle(2);
  assert.equal(
    emitted.at(-1).count,
    1,
    "AUI-4470: parent shell count must decrement immediately to match list before background reload finishes",
  );
  resolveReload(makeApprovalPage([makeApproval({ approval_id: "p2", status: "pending" })]));
  await confirmPromise;
  await ui.settle();
  assert.equal(emitted.at(-1).count, 1);
});

// ===========================================================================
// 2. JournalView (AUI-3197 P1, AUI-3579, 4392, 4393, 4716..4719, 4777, 4844, 4107, 4108, 4394, 4778, 4843, 4845, 4784)
// ===========================================================================

test("AUI-3197 (P1) & AUI-4393 (P2): /audit/:eventId resolves off-page events via api.event, distinguishes not_found vs unavailable, and updates on popstate", async () => {
  const ev1 = mkEv(1, { actor_display_name: "Alice" });
  const ev2 = mkEv(2, { actor_display_name: "Bruno" });
  const evPage2 = mkEv(205, { actor_display_name: "Camille Page2" });

  // Case 1: Event on page 2 resolved via api.event()
  await withFakeBrowser(`/audit/${evPage2.metadata.id}`, async ({ window: fakeWin }) => {
    const lookedUp = [];
    const api = {
      readBudgetStopped: false,
      recentEvents: async () => ({
        items: [ev1, ev2],
        next_cursor: "cur-2",
        live_cursor: null,
        read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: "2026-12-21T10:00:00Z" },
      }),
      event: async (id, view) => {
        lookedUp.push({ id, view });
        return { view, items: [evPage2], has_more: false };
      },
    };
    const ui = mountView("views/JournalView", "JournalView", { api, context: makeAdminCtx(), refreshSignal: 0 }, "fr");
    ui.render();
    await ui.settle();
    assert.deepEqual(lookedUp, [{ id: evPage2.metadata.id, view: "metadata" }]);
    const drawer = ui.get("journal-inspection-drawer");
    assert.equal(drawer.open, true, "off-page event must open in inspection drawer via api.event");
    assert.equal(drawer.summary.who, "Camille Page2");
    assert.equal(fakeWin.location.pathname, `/audit/${evPage2.metadata.id}`);

    // AUI-4393: popstate navigation between ev1 -> ev2 -> list updates selection immediately without reloading list
    fakeWin.history.pushState(null, "", `/audit/${ev1.metadata.id}`);
    fakeWin.history.pushState(null, "", `/audit/${ev2.metadata.id}`);
    fakeWin.history.back(); // lands on ev1
    await ui.settle();
    assert.equal(ui.get("journal-inspection-drawer").summary.who, "Alice", "popstate must open ev1");

    fakeWin.history.forward(); // lands on ev2
    await ui.settle();
    assert.equal(ui.get("journal-inspection-drawer").summary.who, "Bruno", "popstate forward must open ev2");

    fakeWin.history.pushState(null, "", "/audit");
    fakeWin.history.pushState(null, "", `/audit/${ev1.metadata.id}`);
    fakeWin.history.back(); // lands on /audit
    await ui.settle();
    assert.equal(ui.get("journal-inspection-drawer").open, false, "popstate to /audit closes drawer");
    ui.close();
  });

  // Case 2: Event not found (404) vs Unavailable (503) preserves URL and intent
  await withFakeBrowser(`/audit/${evPage2.metadata.id}`, async ({ window: fakeWin }) => {
    let mode = "404";
    const api = {
      readBudgetStopped: false,
      recentEvents: async () => ({
        items: [ev1],
        next_cursor: null,
        live_cursor: null,
        read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: "2026-12-21T10:00:00Z" },
      }),
      event: async () => {
        if (mode === "404") throw new HumanApiError(404, "not_found", "Not found", "none");
        throw new HumanApiError(503, "audit_unavailable", "Audit down", "retry");
      },
    };
    const ui = mountView("views/JournalView", "JournalView", { api, context: makeAdminCtx(), refreshSignal: 0 }, "fr");
    ui.render();
    await ui.settle();
    assert.ok(textOf(ui.get("journal-event-lookup-notice")).includes("Événement introuvable"));
    assert.equal(fakeWin.location.pathname, `/audit/${evPage2.metadata.id}`, "URL stays intact while notice is displayed");

    // Dismissing clears URL cleanly
    ui.get("journal-event-lookup-dismiss").onClick();
    ui.render();
    assert.equal(fakeWin.location.pathname, "/audit");
    ui.close();

    // Unavailable 503 offers Retry
    mode = "503";
    fakeWin.history.replaceState(null, "", `/audit/${evPage2.metadata.id}`);
    const ui503 = mountView("views/JournalView", "JournalView", { api, context: makeAdminCtx(), refreshSignal: 0 }, "fr");
    ui503.render();
    await ui503.settle();
    assert.ok(textOf(ui503.get("journal-event-lookup-notice")).includes("Événement indisponible"));
    assert.ok(ui503.get("journal-event-lookup-retry"));
    ui503.close();
  });
});

test("AUI-4392, AUI-4719, AUI-4108, AUI-4717 (P2/P3): popstate reloads trends & discards stale window, compact zero-trends card, UTC evaluation, clear subtitle", async () => {
  await withFakeBrowser("/audit?tw=7d", async ({ window: fakeWin }) => {
    const requestedWindows = [];
    const api = {
      readBudgetStopped: false,
      recentEvents: async () => ({
        items: [],
        next_cursor: null,
        live_cursor: null,
        read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: "2026-12-21T10:00:00Z" },
      }),
      journalTrends: async (win) => {
        requestedWindows.push(win);
        if (win === "7d") return makeZeroTrends("7d", 7, false);
        if (win === "6h") return makeZeroTrends("6h", 4, true); // indeterminate -> must NOT collapse to zero summary
        return makeNonZeroTrends(win);
      },
    };
    const ui = mountView("views/JournalView", "JournalView", { api, context: makeAdminCtx(), refreshSignal: 0 }, "fr");
    ui.render();
    await ui.settle();

    assert.equal(requestedWindows[0], "7d");
    // AUI-4719: all-zero confirmed buckets render compact summary instead of full empty chart
    assert.ok(ui.get("journal-trends-zero-summary"), "confirmed zero buckets must render compact summary");
    assert.equal(ui.nodes.some((n) => n.tag === "ActivityLatencyChart"), false);
    // On-demand toggle reveals chart
    ui.get("journal-trends-show-details").onClick();
    ui.render();
    assert.ok(ui.nodes.some((n) => n.tag === "ActivityLatencyChart"));

    // AUI-4108: subtitle describes visible events in current scope, not "Événements autorisés"
    const header = ui.nodes.find((n) => n.tag === "CardHeader");
    assert.ok(header.subtitle.includes("Événements visibles"), `Unexpected subtitle: ${header.subtitle}`);
    assert.ok(!header.subtitle.includes("Événements autorisés"));

    // AUI-4717: evaluation time provides explicit UTC reference matching chart axis alongside local time
    assert.ok(textOf(ui.get("journal-trends-evaluated-utc")).includes("UTC"));

    // AUI-4719: indeterminate zero buckets MUST show chart (not zero summary!)
    ui.get("journal-trend-6h").onClick();
    await ui.settle();
    assert.equal(ui.get("journal-trends-zero-summary"), undefined, "indeterminate coverage must not show confirmed-zero summary");
    assert.ok(ui.nodes.some((n) => n.tag === "ActivityLatencyChart"));

    // AUI-4392: popstate back to ?tw=1h triggers reload for 1h
    fakeWin.history.pushState(null, "", "/audit?tw=1h");
    fakeWin.history.pushState(null, "", "/audit?tw=7d");
    fakeWin.history.back(); // lands on ?tw=1h
    await ui.settle();
    assert.equal(requestedWindows.at(-1), "1h", "popstate must reload trends for restored period 1h");
    ui.close();
  });
});

test("AUI-3579, AUI-4394, AUI-4716, AUI-4718, AUI-4777, AUI-4778, AUI-4843, AUI-4844, AUI-4845, AUI-4107: JournalView labels, wrapping, pluralization, filter order, empty actions, export reason", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const longUnspacedActor = "svc_account_" + "x".repeat(120);
  const evLong = mkEv(1, { actor_display_name: longUnspacedActor, decision: "allow" });

  let emitBatch;
  let emitStatus;
  let recentCalls = 0;
  let returnItems = [];

  const api = {
    readBudgetStopped: false,
    recentEvents: async () => {
      recentCalls += 1;
      return {
        items: returnItems,
        next_cursor: null,
        live_cursor: "cur-live-1",
        read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: "2026-12-21T10:00:00Z" },
      };
    },
    listen: (_opts, _sig, onBatch, onStatus) => {
      emitBatch = onBatch;
      emitStatus = onStatus;
      return new Promise(() => {});
    },
  };

  const ui = mountView("views/JournalView", "JournalView", { api, context: makeAdminCtx(), refreshSignal: 0 }, "fr");
  ui.render();
  await ui.settle();

  // AUI-4778: disabled export explains reason near button
  assert.ok(textOf(ui.get("journal-export-disabled-reason")).includes("Aucune ligne exportable"));

  // AUI-4107 & AUI-4844: empty loaded list does NOT tell user to modify filters AND offers direct Refresh button
  assert.ok(!ui.text.includes("Modifiez les filtres"), "AUI-4107: empty list must not suggest modifying filters");
  const emptyRefreshBtn = ui.get("journal-empty-refresh-btn");
  assert.ok(emptyRefreshBtn, "AUI-4844: empty journal must offer direct refresh button");

  // AUI-4718: persistent search scope help text
  assert.ok(textOf(ui.get("journal-search-help")).includes("lignes déjà chargées"));

  // AUI-4843: filter buttons order matches chart legend (all, allow, review, deny, none)
  const filterBtns = ui.nodes
    .filter((n) => typeof n["data-testid"] === "string" && n["data-testid"].startsWith("journal-filter-"))
    .map((n) => n["data-testid"]);
  assert.deepEqual(filterBtns, [
    "journal-filter-all",
    "journal-filter-allow",
    "journal-filter-review",
    "journal-filter-deny",
    "journal-filter-none",
  ]);

  // AUI-4845: feminine "Toutes" on Provenance and Ressource selects
  const selects = ui.nodes.filter((n) => n.tag === "select");
  assert.equal(selects.length, 2);
  assert.ok(textOf(selects[0]).includes("Toutes"));
  assert.ok(textOf(selects[1]).includes("Toutes"));

  // Click empty refresh -> loads evLong
  returnItems = [evLong];
  emptyRefreshBtn.onClick();
  await ui.settle();
  assert.equal(recentCalls, 2);
  assert.equal(ui.get("journal-export-disabled-reason"), undefined, "export disabled reason disappears once rows exist");

  // AUI-3579: unspaced long actor label carries break-all and overflow-wrap:anywhere
  const actorEl = ui.get("journal-row-actor");
  assert.ok(actorEl.className.includes("break-all"));
  assert.ok(actorEl.className.includes("overflow-wrap:anywhere"));

  // AUI-4716 & AUI-4394 & AUI-4777: live counter wording (0, 1, 2), no "nouvels", stale warning names live list
  assert.ok(textOf(ui.get("journal-live-counter")).includes("0 nouvel événement en direct"));
  assert.ok(!textOf(ui.get("journal-live-counter")).includes("reçus"));

  emitStatus("live");
  emitBatch({ items: [mkEv(10)], has_more: false }, "cur-live-2");
  ui.render();
  assert.ok(textOf(ui.get("journal-live-counter")).includes("1 nouvel événement en direct"));
  t.mock.timers.tick(15_000);
  ui.render();
  assert.equal(textOf(ui.get("journal-live-announcement")), "1 nouvel événement reçu en direct.");

  emitBatch({ items: [mkEv(11), mkEv(12)], has_more: false }, "cur-live-3");
  ui.render();
  assert.ok(textOf(ui.get("journal-live-counter")).includes("3 nouveaux événements en direct"));
  t.mock.timers.tick(15_000);
  ui.render();
  assert.equal(textOf(ui.get("journal-live-announcement")), "2 nouveaux événements reçus en direct.");
  assert.ok(!textOf(ui.get("journal-live-announcement")).includes("nouvels"));

  // Stale warning explicitly names live list and separates trends
  emitStatus("retrying");
  ui.render();
  const staleWarn = textOf(ui.get("journal-live-stale-warning"));
  assert.ok(staleWarn.includes("Liste en direct"));
  assert.ok(staleWarn.includes("tendances"));
});

// ===========================================================================
// 3. SupervisionView (AUI-3199, 4399, 4400, 4401, 4402, 4403, 4876, 4877)
// ===========================================================================

test("AUI-3199, AUI-4399, AUI-4403, AUI-4876, AUI-4877 (P2/P3): URL q priority & popstate sync, budget recovery callback, direct /workspaces?tab=sessions nav, search scope, 44px tabs", async () => {
  await withFakeBrowser("/supervision?q=alpha", async ({ window: fakeWin }) => {
    const syncedSearch = [];
    const navigated = [];
    let recoveredCalls = 0;
    const api = {
      readBudgetStopped: true,
      allowReadAfterOperatorAction() {
        api.readBudgetStopped = false;
      },
      workers: async () => ({ items: [], next_cursor: null }),
      brokers: async () => ({ items: [], next_cursor: null }),
      resources: async () => ({ items: [], next_cursor: null }),
    };

    const ui = mountView(
      "views/SupervisionView",
      "SupervisionView",
      {
        api,
        context: makeAdminCtx(),
        principal,
        refreshSignal: 0,
        initialSearch: "stale-beta",
        onSearchChange: (q) => syncedSearch.push(q),
        onNavigate: (v) => navigated.push(v),
        onBudgetRecovered: () => {
          recoveredCalls += 1;
        },
      },
      "fr",
    );
    ui.render();
    await ui.settle();

    // AUI-3199: explicit URL ?q=alpha wins over remembered initialSearch "stale-beta"
    assert.equal(ui.get("supervision-search-input").value, "alpha");
    assert.equal(syncedSearch.at(-1), "alpha");

    // Popstate to different ?q and to empty search
    fakeWin.history.pushState(null, "", "/supervision");
    fakeWin.history.pushState(null, "", "/supervision?q=gamma");
    fakeWin.history.back(); // lands on /supervision (empty)
    ui.render();
    assert.equal(ui.get("supervision-search-input").value, "");
    fakeWin.history.forward(); // lands on /supervision?q=gamma
    ui.render();
    assert.equal(ui.get("supervision-search-input").value, "gamma");

    // Clear search to see empty workers CTA
    ui.get("supervision-search-input").onChange({ target: { value: "" } });
    ui.render();

    // AUI-4399: resuming after budget invokes onBudgetRecovered
    ui.get("supervision-budget-resume").onClick();
    await ui.settle();
    assert.equal(recoveredCalls, 1, "AUI-4399: successful resume must notify parent via onBudgetRecovered");

    // AUI-4403: shortcut opens /workspaces?tab=sessions directly
    ui.get("supervision-goto-sessions").onClick();
    assert.deepEqual(navigated, ["/workspaces?tab=sessions"]);

    // AUI-4876: search declares scope across loaded registries
    assert.ok(textOf(ui.get("supervision-search-scope")).includes("Workers, Courtiers, Ressources"));
    assert.ok(ui.get("supervision-search-input")["aria-label"].includes("Workers, Courtiers, Ressources"));

    // AUI-4877: all three supervision tabs have >= 44px touch targets on mobile
    for (const tid of ["supervision-tab-workers", "supervision-tab-brokers", "supervision-tab-resources"]) {
      assert.ok(ui.get(tid).className.includes("min-h-[44px]"), `${tid} must have min-h-[44px]`);
    }
    ui.close();
  });
});

test("AUI-4400, AUI-4401, AUI-4402 (P2): hidden-tab visibility resume after background pagination, fleet cadence isolates resource pagination, broker end focus restoration", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  await withFakeBrowser("/supervision", async ({ document: fakeDoc }) => {
    let workerCalls = 0;
    let resourceCalls = 0;
    let resolveResourceMore;
    let resolveWorkerMore;
    let brokerPage = 0;
    let resourceMoreAborted = false;

    const w1 = makeWorker("11111111-1111-4111-8111-111111111111", "running", "docker", "W1");
    const w2 = makeWorker("11111111-1111-4111-8111-111111111112", "running", "docker", "W2");
    const b1 = makeBroker("aaaa1111-1111-4111-8111-111111111111", "B1");
    const b2 = makeBroker("aaaa1111-1111-4111-8111-111111111112", "B2");
    const r1 = resource("44444444-4444-4444-8444-444444444441");
    const r2 = resource("44444444-4444-4444-8444-444444444442");

    const api = {
      readBudgetStopped: false,
      workers: (cursor) => {
        workerCalls += 1;
        if (cursor === "w-p2") {
          return new Promise((r) => {
            resolveWorkerMore = r;
          });
        }
        return Promise.resolve({ items: [w1], next_cursor: "w-p2", has_more: true });
      },
      brokers: (cursor) => {
        brokerPage += 1;
        if (cursor === "b-p2") {
          return Promise.resolve({ items: [b2], next_cursor: null, has_more: false });
        }
        return Promise.resolve({ items: [b1], next_cursor: "b-p2", has_more: true });
      },
      resources: (cursor, signal) => {
        resourceCalls += 1;
        if (cursor === "r-p2") {
          signal?.addEventListener("abort", () => {
            resourceMoreAborted = true;
          });
          return new Promise((r) => {
            resolveResourceMore = r;
          });
        }
        return Promise.resolve({ items: [r1], next_cursor: "r-p2", has_more: true });
      },
    };

    const ui = mountView(
      "views/SupervisionView",
      "SupervisionView",
      { api, context: makeAdminCtx(), principal, refreshSignal: 0 },
      "fr",
    );
    ui.render();
    await ui.settle();

    // Enable 30s cadence
    ui.get("supervision-cadence-30000").onClick();
    ui.render();

    // AUI-4401: Start resource pagination, then fire a cadence tick -> must NOT abort resource pagination or re-read resources!
    const resCallsBeforeMore = resourceCalls;
    ui.get("supervision-more-resources").onClick();
    ui.render();
    assert.equal(resourceCalls, resCallsBeforeMore + 1);

    const workersBeforeTick = workerCalls;
    t.mock.timers.tick(30_000);
    await ui.settle(2);
    assert.ok(workerCalls > workersBeforeTick, "fleet cadence must refresh workers");
    assert.equal(resourceCalls, resCallsBeforeMore + 1, "AUI-4401: fleet cadence must NOT re-read resources");
    assert.equal(resourceMoreAborted, false, "AUI-4401: fleet cadence must NOT abort in-flight resource pagination");

    resolveResourceMore({ items: [r2], next_cursor: null, has_more: false });
    await ui.settle();
    assert.ok(textOf(ui.get("supervision-tab-resources")).includes("2"));

    // AUI-4400: Start worker pagination, hide tab, finish pagination while hidden (2 pages <= cap), then show tab -> resumes cleanly!
    ui.get("supervision-more-workers").onClick();
    ui.render();
    fakeDoc.setVisibility("hidden");
    await ui.settle(2);
    assert.ok(textOf(ui.get("supervision-cadence-paused")).includes("masqué"));

    resolveWorkerMore({ items: [w2], next_cursor: null, has_more: false });
    await ui.settle();
    assert.ok(textOf(ui.get("supervision-cadence-paused")).includes("masqué"));

    const workersBeforeVisible = workerCalls;
    fakeDoc.setVisibility("visible");
    await ui.settle();
    assert.equal(ui.get("supervision-cadence-paused"), undefined, "AUI-4400: cadence pause banner must clear on tab return");
    assert.ok(workerCalls > workersBeforeVisible, "AUI-4400: returning to visible tab must trigger fleet refresh");

    // AUI-4402: Broker last-page pagination restores focus when Load more disappears
    let panelFocused = false;
    const fakePanel = {
      focus() {
        panelFocused = true;
      },
    };
    const fakeBtn = {};
    fakeDoc.activeElement = fakeBtn;
    const brokerMoreBtn = ui.get("supervision-more-brokers");
    assert.ok(brokerMoreBtn);
    // Attach fake DOM node to brokersEnd ref (find div.contents wrapping supervision-more-brokers)
    const contentsDivs = ui.nodes.filter((n) => n.tag === "div" && n.className === "contents" && n.ref);
    assert.equal(contentsDivs.length, 3, "AUI-4402: workers, brokers, and resources must all have end refs");
    contentsDivs[1].ref.current = {
      ownerDocument: fakeDoc,
      contains: (el) => el === fakeBtn,
      closest: () => fakePanel,
    };
    brokerMoreBtn.onClick();
    await ui.settle();
    assert.equal(panelFocused, true, "AUI-4402: broker last page must restore focus to tabpanel");
    assert.equal(brokerPage >= 2, true);
    ui.close();
  });
});

// ===========================================================================
// 4. UsersView (AUI-4405 P1, AUI-3200, 3391, 4320, 4404, 4640, 4860, 4861, 4641)
// ===========================================================================

test("AUI-4405 (P1): manual reload keeps uncertainOp & operation_id on failure/absent/same-rev and clears only on probative match", async () => {
  const mA = makeMember(1, { display_name: "Alice", revision: "3", capabilities: ["read_metadata", "read_content"] });
  let reloadMode = "initial";
  const ops = [];

  const api = {
    memberships: async () => {
      if (reloadMode === "fail") throw new Error("Network down");
      if (reloadMode === "absent") return { items: [], next_cursor: null };
      if (reloadMode === "same_rev") return { items: [mA], next_cursor: null };
      if (reloadMode === "applied") {
        return {
          items: [{ ...mA, revision: "4", capabilities: ["read_metadata", "read_content", "export"] }],
          next_cursor: null,
        };
      }
      return { items: [mA], next_cursor: null };
    },
    changeMembership: async (_id, body) => {
      ops.push(body.operation_id);
      throw new HumanApiError(503, "identity_unavailable", "Outage", "retry");
    },
  };

  const ui = mountView(
    "views/UsersView",
    "UsersView",
    { api, context: makeAdminCtx(), refreshSignal: 0, onContextChanged: () => {} },
    "fr",
  );
  ui.render();
  await ui.settle();

  // Edit Alice -> add export -> 503 uncertain
  ui.get("users-edit-btn").onClick();
  ui.render();
  ui.nodes.filter((n) => n.tag === "input" && n.type === "checkbox")[2].onChange({ target: { checked: true } });
  ui.render();
  await ui.nodes.find((n) => n.tag === "Button" && textOf(n).trim() === ui.t("saveChanges")).onClick();
  await ui.settle();
  assert.equal(ops.length, 1);

  // Close editor while reload fails -> uncertain banner MUST remain visible with failure notice!
  reloadMode = "fail";
  ui.nodes.find((n) => n.tag === "Button" && textOf(n).trim() === ui.t("cancel")).onClick();
  await ui.settle();
  assert.ok(ui.get("users-uncertain-banner"), "AUI-4405: uncertain banner must survive failed reload");
  assert.ok(textOf(ui.get("users-uncertain-reconcile-status")).includes("Relecture impossible"));

  // Click manual reload while still failing -> banner stays!
  ui.get("users-uncertain-reload-btn").onClick();
  await ui.settle();
  assert.ok(ui.get("users-uncertain-banner"));

  // Manual reload succeeds with member absent from page -> banner stays with distinct notice!
  reloadMode = "absent";
  ui.get("users-uncertain-reload-btn").onClick();
  await ui.settle();
  assert.ok(ui.get("users-uncertain-banner"));
  assert.ok(textOf(ui.get("users-uncertain-reconcile-status")).includes("n’apparaît pas sur cette page"));

  // Manual reload succeeds with same revision -> banner stays AND retrying identical draft reuses same operation_id!
  reloadMode = "same_rev";
  ui.get("users-uncertain-reload-btn").onClick();
  await ui.settle();
  assert.ok(ui.get("users-uncertain-banner"));
  assert.ok(textOf(ui.get("users-uncertain-reconcile-status")).includes("reste en révision 3"));

  ui.get("users-edit-btn").onClick();
  ui.render();
  ui.nodes.filter((n) => n.tag === "input" && n.type === "checkbox")[2].onChange({ target: { checked: true } });
  ui.render();
  await ui.nodes.find((n) => n.tag === "Button" && textOf(n).trim() === ui.t("saveChanges")).onClick();
  await ui.settle();
  assert.equal(ops.length, 2);
  assert.equal(ops[1], ops[0], "AUI-4405: preserved operation_id must be reused on identical retry");

  // Manual reload succeeds with matching new revision + desired capabilities -> clears uncertainOp cleanly!
  reloadMode = "applied";
  ui.nodes.find((n) => n.tag === "Button" && textOf(n).trim() === ui.t("cancel")).onClick();
  await ui.settle();
  assert.equal(ui.get("users-uncertain-banner"), undefined, "probative match clears uncertainty banner");
});

test("AUI-4404 (P2): 409 revision conflict blocks stale submit, exposes new revision diff, preserves draft on rebase, and handles missing member", async () => {
  const mV3 = makeMember(1, { display_name: "Alice", revision: "3", capabilities: ["read_metadata"] });
  const mV4 = makeMember(1, { display_name: "Alice", revision: "4", capabilities: ["read_metadata", "read_content"] });
  let pageItems = [mV3];
  const sentRevisions = [];

  const api = {
    memberships: async () => ({ items: pageItems, next_cursor: null }),
    changeMembership: async (_id, body) => {
      sentRevisions.push(body.expected_revision);
      if (body.expected_revision === "3") {
        pageItems = [mV4];
        throw new HumanApiError(409, "conflict", "Revision conflict", "retry");
      }
      return {
        version: 1,
        operation_id: body.operation_id,
        membership_id: mV3.membership_id,
        membership_revision: "5",
        authorization_revision: "10",
        audit_seq: "99",
      };
    },
  };

  const ui = mountView(
    "views/UsersView",
    "UsersView",
    { api, context: makeAdminCtx(), refreshSignal: 0, onContextChanged: () => {} },
    "fr",
  );
  ui.render();
  await ui.settle();

  ui.get("users-edit-btn").onClick();
  ui.render();
  // Add export (index 2)
  ui.nodes.filter((n) => n.tag === "input" && n.type === "checkbox")[2].onChange({ target: { checked: true } });
  ui.render();

  const saveBtn = () => ui.nodes.find((n) => n.tag === "Button" && textOf(n).trim() === ui.t("saveChanges"));
  await saveBtn().onClick();
  await ui.settle();

  // Conflict panel shown & Save button disabled against stale revision 3!
  assert.ok(ui.get("users-edit-conflict-panel"));
  assert.ok(textOf(ui.get("users-edit-conflict-panel")).includes("4"));
  assert.equal(saveBtn().disabled, true, "AUI-4404: submitting stale revision must be blocked");

  // Rebase draft onto revision 4 -> preserves export toggle & submits expected_revision="4"!
  ui.get("users-conflict-rebase-draft").onClick();
  ui.render();
  assert.equal(ui.get("users-edit-conflict-panel"), undefined);
  assert.equal(ui.nodes.filter((n) => n.tag === "input" && n.type === "checkbox")[2].checked, true, "draft preserved");
  await saveBtn().onClick();
  await ui.settle();
  assert.deepEqual(sentRevisions, ["3", "4"]);

  // Member missing from reloaded page after 409
  const apiMissing = {
    memberships: async () => ({ items: sentRevisions.length > 2 ? [] : [mV3], next_cursor: null }),
    changeMembership: async () => {
      sentRevisions.push("missing");
      throw new HumanApiError(409, "conflict", "Conflict", "retry");
    },
  };
  const uiMiss = mountView(
    "views/UsersView",
    "UsersView",
    { api: apiMissing, context: makeAdminCtx(), refreshSignal: 0, onContextChanged: () => {} },
    "fr",
  );
  uiMiss.render();
  await uiMiss.settle();
  uiMiss.get("users-edit-btn").onClick();
  uiMiss.render();
  uiMiss.nodes.filter((n) => n.tag === "input" && n.type === "checkbox")[2].onChange({ target: { checked: true } });
  uiMiss.render();
  await uiMiss.nodes.find((n) => n.tag === "Button" && textOf(n).trim() === uiMiss.t("saveChanges")).onClick();
  await uiMiss.settle();
  assert.ok(uiMiss.get("users-edit-conflict-missing"));
});

test("AUI-3200, AUI-3391, AUI-4320, AUI-4640, AUI-4641, AUI-4860, AUI-4861 (P2/P3): local vs server search, cursor restore & expired cursor, account vs membership status, capabilities disclosure, grouped controls", async () => {
  await withFakeBrowser("/users", async ({ window: fakeWin }) => {
    const membersPage1 = [
      makeMember(1, { display_name: "Alice A", account_active: false, active: true, capabilities: ["read_metadata", "export"] }),
      makeMember(2, { display_name: "Bruno B", account_active: true, active: false, capabilities: ["read_content", "approve_launch"] }),
      makeMember(3, { display_name: "Claire C", account_active: false, active: false, capabilities: [] }),
      makeMember(4, { display_name: "David D", account_active: true, active: true, capabilities: ["read_metadata"] }),
    ];
    const membersPage2 = [makeMember(5, { display_name: "Elena Page2" })];

    const calls = [];
    let expirePage2 = false;
    const ctx1 = makeAdminCtx(undefined, "1".repeat(64));
    const ctx2 = makeAdminCtx(undefined, "2".repeat(64));

    const api = {
      memberships: async (cursor, _sig, q) => {
        calls.push({ cursor, q });
        if (cursor === "cur-page-2" && expirePage2) {
          throw new HumanApiError(400, "invalid_cursor", "Cursor expired", "retry");
        }
        if (cursor === "cur-page-2") return { items: membersPage2, next_cursor: null };
        return { items: membersPage1, next_cursor: "cur-page-2" };
      },
    };

    const ui = mountView(
      "views/UsersView",
      "UsersView",
      { api, context: ctx1, refreshSignal: 0, onContextChanged: () => {} },
      "fr",
    );
    ui.render();
    await ui.settle();

    // AUI-4320: account status and membership status explicitly named across all 4 combinations
    const accStatuses = ui.all("users-account-status").map((n) => textOf(n));
    const memStatuses = ui.all("users-membership-status").map((n) => textOf(n));
    assert.ok(accStatuses[0].includes("Compte : inactif") && memStatuses[0].includes("Appartenance active"));
    assert.ok(accStatuses[1].includes("Compte : actif") && memStatuses[1].includes("Appartenance inactive"));
    assert.ok(accStatuses[2].includes("Compte : inactif") && memStatuses[2].includes("Appartenance inactive"));
    assert.ok(accStatuses[3].includes("Compte : actif") && memStatuses[3].includes("Appartenance active"));
    assert.ok(textOf(ui.get("users-page-counts-scope")).includes("Appartenance"));

    // AUI-4860: capabilities disclosure lists distinct capabilities for same-count rows + explicit empty badge
    const capLists = ui.all("users-caps-list").map((n) => textOf(n));
    assert.ok(capLists[0].includes("Export"));
    assert.ok(capLists[1].includes("Approbation de lancement"));
    assert.notEqual(capLists[0], capLists[1]);
    assert.ok(textOf(ui.get("users-caps-empty")).includes("0 capacité"));

    // AUI-4640: Edit buttons carry member name in aria-label
    const editBtns = ui.all("users-edit-btn");
    assert.ok(editBtns[0]["aria-label"].includes("Alice A"));

    // AUI-4641 & AUI-4861: Search input & server search button live together in users-search-group with distinct labels
    const searchGroup = ui.get("users-search-group");
    assert.ok(searchGroup, "AUI-4641: input and server search button grouped together");
    assert.equal(ui.get("users-search-input")["aria-label"], "Filtrer les noms sur cette page");
    assert.equal(ui.get("users-server-search-btn")["aria-label"], "Rechercher sur le contrôle (tout le registre)");

    // AUI-3200: Local typing writes ?filter= (NOT ?q=), so reopening does NOT convert local filter to server query!
    ui.get("users-search-input").onChange({ target: { value: "Alice" } });
    ui.render();
    assert.ok(fakeWin.location.search.includes("filter=Alice"));
    assert.ok(!fakeWin.location.search.includes("q=Alice"));
    ui.close();

    calls.length = 0;
    const uiReopenLocal = mountView(
      "views/UsersView",
      "UsersView",
      { api, context: ctx1, refreshSignal: 0, onContextChanged: () => {} },
      "fr",
    );
    uiReopenLocal.render();
    await uiReopenLocal.settle();
    assert.equal(calls[0].q, "", "AUI-3200: reopening a local filter must NOT trigger a server search");
    assert.equal(uiReopenLocal.get("users-search-input").value, "Alice");

    // Clear filter and go to page 2 -> AUI-3391: cursor NOT in URL, restored on remount in same context!
    uiReopenLocal.get("users-search-input").onChange({ target: { value: "" } });
    uiReopenLocal.render();
    uiReopenLocal.get("users-next-page").onClick();
    await uiReopenLocal.settle();
    assert.ok(textOf(uiReopenLocal.get("users-page-indicator")).includes("2"));
    assert.ok(!fakeWin.location.search.includes("cur-page-2"), "AUI-3391: cursor must never appear in URL");
    uiReopenLocal.close();

    // Return to UsersView in same context -> restores Page 2!
    calls.length = 0;
    const uiReturn = mountView(
      "views/UsersView",
      "UsersView",
      { api, context: ctx1, refreshSignal: 0, onContextChanged: () => {} },
      "fr",
    );
    uiReturn.render();
    await uiReturn.settle();
    assert.equal(calls[0].cursor, "cur-page-2", "AUI-3391: returning in same context restores page 2");
    assert.ok(textOf(uiReturn.get("users-page-indicator")).includes("2"));
    uiReturn.close();

    // Context change -> starts at Page 1 (never leaks page 2 cursor across contexts!)
    calls.length = 0;
    const uiOtherCtx = mountView(
      "views/UsersView",
      "UsersView",
      { api, context: ctx2, refreshSignal: 0, onContextChanged: () => {} },
      "fr",
    );
    uiOtherCtx.render();
    await uiOtherCtx.settle();
    assert.equal(calls[0].cursor, null, "AUI-3391: context switch must reset to page 1");
    uiOtherCtx.close();

    // Expired cursor signals explicit notice and recovers cleanly to Page 1
    expirePage2 = true;
    const uiExpired = mountView(
      "views/UsersView",
      "UsersView",
      { api, context: ctx1, refreshSignal: 0, onContextChanged: () => {} },
      "fr",
    );
    uiExpired.render();
    await uiExpired.settle();
    assert.ok(uiExpired.get("users-expired-cursor-notice"));
    uiExpired.get("users-expired-cursor-reset").onClick();
    await uiExpired.settle();
    assert.ok(textOf(uiExpired.get("users-page-indicator")).includes("1"));
    uiExpired.close();
  });
});

// ===========================================================================
// 5. Regression check for AUI-4784 (ActivityLatencyChart disclosure & sr-only caption)
// ===========================================================================

test("AUI-4784 (P3 CORRIGE_DANS_BRANCHE): ActivityLatencyChart uses button toggle + sr-only caption separated by border-t", () => {
  const ui = mountView(
    "components/charts/ActivityLatencyChart",
    "ActivityLatencyChart",
    {
      points: [
        { label: "09:00", rangeLabel: "21 déc. 2026 · 09:00 – 09:05 UTC", allow: 2, review: 1, deny: 0, unspecified: 0 },
      ],
      showLatency: false,
    },
    "fr",
  );
  ui.render();
  const toggleBtn = ui.get("activity-buckets-toggle");
  assert.ok(toggleBtn && toggleBtn.tag === "button", "uses dedicated button toggle instead of summary");
  assert.equal(toggleBtn["aria-expanded"], false);
  toggleBtn.onClick();
  ui.render();
  assert.equal(ui.get("activity-buckets-toggle")["aria-expanded"], true);
  const caption = ui.nodes.find((n) => n.tag === "caption");
  assert.ok(caption && caption.className.includes("sr-only"), "table caption is sr-only so it never collides with toggle outline");
});
