import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { HumanApiError } from "../src/human-api.ts";
import { catalogue, context, principal, uuid, secondUuid } from "./human-fixtures.mjs";

const _open = [];
afterEach(() => {
  while (_open.length) _open.pop().close();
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
  const listeners = new Map();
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
          for (const cb of listeners.get("popstate") ?? []) cb({ type: "popstate", state: historyStack[historyIdx].state });
        }
      },
    },
    addEventListener(type, cb) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(cb);
    },
    removeEventListener(type, cb) {
      listeners.get(type)?.delete(cb);
    },
    dispatchEvent(ev) {
      for (const cb of listeners.get(ev.type) ?? []) cb(ev);
    },
  };
  syncLoc();

  globalThis.window = fakeWindow;
  globalThis.document = { visibilityState: "visible", activeElement: null, body: {} };

  const restore = () => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  };
  return Promise.resolve()
    .then(() => fn({ window: fakeWindow, historyStack, getIndex: () => historyIdx }))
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

function makeAdminCtx(caps = ["read_metadata", "read_content", "manage_memberships", "read_memberships", "read_tenant_metadata"], ops = {}) {
  const hasTenantMeta = caps.includes("read_tenant_metadata");
  return {
    ...context("d".repeat(64), "administration"),
    capabilities: caps,
    operations: catalogue({
      memberships_read: ["granted", "organization", "available"],
      memberships_manage: ["granted", "organization", "available"],
      configuration_read: ["granted", "tenant", "available"],
      quota_read: ["granted", "tenant", "available"],
      usage_read: ["granted", "tenant", "available"],
      ...(hasTenantMeta ? { events_read_metadata: ["granted", "organization", "available"] } : {}),
      ...ops,
    }),
  };
}

function makeIntegrity(segments = 2) {
  return {
    tenant_id: "tenant-a",
    valid: true,
    event_count: 120,
    head_hash: "a".repeat(64),
    error: null,
    stored_events: 100,
    retention: {
      capability: true,
      segments,
      archived_through_seq: segments > 0 ? 20 : 0,
      reclaimed_events: segments > 0 ? 20 : 0,
      reclaimed_bytes: segments > 0 ? 4096 : 0,
      last: null,
      segment_list: [],
    },
    read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: "2026-12-20T10:00:00Z" },
  };
}

function makeConfig(entries) {
  return {
    evaluated_at: "2026-12-20T10:00:00Z",
    entries,
    read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: "2026-12-20T10:00:00Z" },
  };
}

function makeQuota(at = "2026-12-20T10:00:00Z") {
  return {
    evaluated_at: at,
    source: "tenant_worker_reservations",
    max_timeout_seconds: "3600",
    quota: {
      max_active_workers: "10",
      max_cpu_millis: "4000",
      max_memory_bytes: String(1024n << 20n),
      held_workers: "1",
      held_cpu_millis: "500",
      held_memory_bytes: String(128n << 20n),
    },
    read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: at },
  };
}

function makeAllocation(idx, workerId, durationSec = 5) {
  const ns = BigInt(durationSec) * 1_000_000_000n;
  return {
    attempt_id: `40000000-0000-4000-8000-${String(idx).padStart(12, "0")}`,
    worker_id: workerId,
    terminal_observation_id: `obs-${idx}`,
    started_at: "2026-12-20T09:59:00Z",
    finished_at: "2026-12-20T09:59:05Z",
    duration_ns: String(ns),
    cpu_millicore_nanoseconds: String(ns * 100n),
    memory_byte_nanoseconds: String(ns * (64n << 20n)),
    method_version: 1,
    billable: false,
    source: {
      authority_id: "auth-local",
      runtime_kind: "docker",
      container_id: `ctr-${idx}`,
      spec_hash: "c".repeat(64),
      provenance: "observed",
    },
  };
}

// ===========================================================================
// 1. ApprovalsView (P1: AUI-1558, AUI-1559, AUI-1560, AUI-1565 + P2/P3)
// ===========================================================================

test("AUI-1558 (P1): ApprovalsView preserves operation_id on uncertain failure, reconciles, and allocates a new id when intent changes", async () => {
  const calls = [];
  let decideAttempt = 0;
  let serverStatus = "pending";
  const api = {
    pendingApprovals: async () => makeApprovalPage([makeApproval({ status: serverStatus })]),
    decideApproval: async (id, req) => {
      calls.push({ id, ...req });
      decideAttempt += 1;
      if (decideAttempt === 1) {
        throw new DOMException("Network timeout", "TimeoutError");
      }
      if (decideAttempt === 2) {
        serverStatus = "approved";
        return {
          version: 1,
          approval_id: id,
          decision: req.decision,
          decided_at: "2026-12-21T08:00:00Z",
          audit_event_id: secondUuid,
          audit_hash: "sha256:" + "d".repeat(64),
        };
      }
      return {
        version: 1,
        approval_id: id,
        decision: req.decision,
        decided_at: "2026-12-21T08:05:00Z",
        audit_event_id: secondUuid,
        audit_hash: "sha256:" + "e".repeat(64),
      };
    },
  };

  const ui = mountView("views/ApprovalsView", "ApprovalsView", { api, refreshSignal: 0 }, "fr");
  ui.render();
  await ui.settle();

  ui.get("approval-approve-btn").onClick();
  ui.render();
  ui.get("approval-reason-input").onChange({ target: { value: "Fenêtre maintenance" } });
  ui.render();

  // First attempt times out -> uncertain outcome, dialog stays open, reconciliation sees still pending
  await ui.get("approval-confirm-dialog").onConfirm();
  await ui.settle();
  assert.equal(calls.length, 1);
  assert.equal(ui.get("approval-confirm-dialog").open, true, "dialog must stay open on uncertain failure");
  assert.ok(ui.get("approval-uncertain-notice"), "must present explicit uncertain-outcome notice");

  // Retry with identical approval_id + decision + reason MUST reuse exact same operation_id!
  await ui.get("approval-confirm-dialog").onConfirm();
  await ui.settle();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].operation_id, calls[0].operation_id, "exact retry must preserve operation_id");
  assert.equal(ui.get("approval-confirm-dialog").open, false, "dialog closes on confirmed decision");

  // Changing reason after uncertain timeout MUST allocate a fresh operation_id
  let intentCalls = [];
  const apiIntent = {
    pendingApprovals: async () => makeApprovalPage([makeApproval({ approval_id: "appr-intent", status: "pending" })]),
    decideApproval: async (id, req) => {
      intentCalls.push({ id, ...req });
      if (intentCalls.length === 1) throw new DOMException("Timed out", "TimeoutError");
      return {
        version: 1,
        approval_id: id,
        decision: req.decision,
        decided_at: "2026-12-21T08:10:00Z",
        audit_event_id: secondUuid,
        audit_hash: "sha256:" + "f".repeat(64),
      };
    },
  };
  const uiIntent = mountView("views/ApprovalsView", "ApprovalsView", { api: apiIntent, refreshSignal: 0 }, "fr");
  uiIntent.render();
  await uiIntent.settle();
  uiIntent.get("approval-approve-btn").onClick();
  uiIntent.render();
  uiIntent.get("approval-reason-input").onChange({ target: { value: "Motif A" } });
  uiIntent.render();
  await uiIntent.get("approval-confirm-dialog").onConfirm();
  await uiIntent.settle();
  uiIntent.get("approval-reason-input").onChange({ target: { value: "Motif B" } });
  uiIntent.render();
  await uiIntent.get("approval-confirm-dialog").onConfirm();
  await uiIntent.settle();
  assert.equal(intentCalls.length, 2);
  assert.notEqual(intentCalls[1].operation_id, intentCalls[0].operation_id, "changed intent must allocate a new operation_id");

  // Reconciliation auto-closes if server already committed during uncertain response
  let reconcileDecided = false;
  const calls2 = [];
  const api2 = {
    pendingApprovals: async () =>
      makeApprovalPage([makeApproval({ approval_id: "appr-2", status: reconcileDecided ? "approved" : "pending" })]),
    decideApproval: async (id, req) => {
      calls2.push({ id, ...req });
      reconcileDecided = true;
      throw new HumanApiError(504, "request_timeout", "Gateway timeout", "retry");
    },
  };
  const ui2 = mountView("views/ApprovalsView", "ApprovalsView", { api: api2, refreshSignal: 0 }, "en");
  ui2.render();
  await ui2.settle();
  ui2.get("approval-approve-btn").onClick();
  ui2.render();
  await ui2.get("approval-confirm-dialog").onConfirm();
  await ui2.settle();
  assert.equal(calls2.length, 1);
  assert.equal(
    ui2.get("approval-confirm-dialog").open,
    false,
    "reconciliation detecting already-decided approval must close dialog cleanly",
  );
});

test("AUI-1559 (P1): ApprovalsView resets obsolete workspace filter when reloaded items lack that workspace", async () => {
  let phase = 1;
  const wsA = "11111111-1111-4111-8111-111111111111";
  const api = {
    pendingApprovals: async () => {
      if (phase === 1) {
        return makeApprovalPage([
          makeApproval({ approval_id: "appr-a", data_workspace_id: wsA, data_workspace_slug: "ws-alpha" }),
        ]);
      }
      // Phase 2: new pending item has NO data_workspace_id at all
      return makeApprovalPage([makeApproval({ approval_id: "appr-no-ws", action_summary: "Nouvelle demande sans espace" })]);
    },
  };
  const ui = mountView("views/ApprovalsView", "ApprovalsView", { api, refreshSignal: 0 }, "fr");
  ui.render();
  await ui.settle();

  // Select workspace A filter
  const wsBtn = ui.get("approvals-ws-filter-ws-alpha");
  assert.ok(wsBtn, "workspace A filter button present");
  wsBtn.onClick();
  ui.render();
  assert.equal(ui.all("approval-pending-card").length, 1);

  // Reload returns only an item without workspace -> stale filter MUST NOT hide it!
  phase = 2;
  ui.render({ refreshSignal: 1 });
  await ui.settle();
  assert.equal(
    ui.all("approval-pending-card").length,
    1,
    "obsolete workspace filter must reset so new items without workspace remain visible",
  );
  assert.ok(ui.text.includes("Nouvelle demande sans espace"));
});

test("AUI-1560 (P1): ApprovalsView never announces 0 pending during initial load, read error, or malformed-only response", async () => {
  // 1. Initial loading
  let resolveInitial;
  const apiLoading = {
    pendingApprovals: () => new Promise((r) => { resolveInitial = r; }),
  };
  const uiLoad = mountView("views/ApprovalsView", "ApprovalsView", { api: apiLoading, refreshSignal: 0 }, "fr");
  uiLoad.render();
  const loadingBadge = uiLoad.get("approvals-pending-badge");
  assert.ok(loadingBadge);
  assert.notEqual(loadingBadge.tone, "emerald", "loading badge must not be emerald");
  assert.ok(!textOf(loadingBadge).includes("0"), "loading badge must not announce 0");
  resolveInitial(makeApprovalPage([], 0));
  await uiLoad.settle();
  assert.equal(uiLoad.get("approvals-pending-badge").tone, "emerald", "complete empty response becomes emerald");

  // 2. Read failure
  const apiErr = {
    pendingApprovals: async () => {
      throw new HumanApiError(503, "audit_unavailable", "Audit indisponible", "retry");
    },
  };
  const uiErr = mountView("views/ApprovalsView", "ApprovalsView", { api: apiErr, refreshSignal: 0 }, "fr");
  uiErr.render();
  await uiErr.settle();
  const errBadge = uiErr.get("approvals-pending-badge");
  assert.notEqual(errBadge.tone, "emerald", "error badge must never be emerald");
  assert.ok(!textOf(errBadge).includes("0"), "error badge must not announce 0");
  assert.ok(!uiErr.text.includes(uiErr.t("noApprovalsDesc")), "error must never show 'toutes traitées'");

  // 3. Malformed-only batch (items=[], malformed_count=2)
  const emittedStates = [];
  const apiMalformed = {
    pendingApprovals: async () => makeApprovalPage([], 2),
  };
  const uiMal = mountView(
    "views/ApprovalsView",
    "ApprovalsView",
    {
      api: apiMalformed,
      refreshSignal: 0,
      onApprovalsStateChange: (s) => emittedStates.push(s),
    },
    "fr",
  );
  uiMal.render();
  await uiMal.settle();
  const malBadge = uiMal.get("approvals-pending-badge");
  assert.equal(malBadge.tone, "amber", "malformed-only badge must warn partial coverage (amber)");
  assert.ok(!uiMal.text.includes(uiMal.t("noApprovalsDesc")), "malformed-only batch must NOT claim all requests resolved");
  assert.ok(uiMal.get("approvals-unreadable-state"), "malformed-only batch must show explicit unreadable state");
  assert.deepEqual(
    emittedStates.at(-1),
    { count: 0, malformedCount: 2 },
    "AUI-1560/1694: ApprovalsView must propagate malformedCount > 0 to parent shell badge",
  );
});

test("AUI-1565 (P1): ApprovalsView confirmation dialog recalls action, requester, workspace, scope and deadline", async () => {
  const wsA = "11111111-1111-4111-8111-111111111111";
  const wsB = "22222222-2222-4222-8222-222222222222";
  const items = [
    makeApproval({
      approval_id: "appr-1",
      action_label: "Publication Git",
      action_summary: "Push branche release-1",
      requester_display_name: "Claire Moreau",
      target_scope_label: "project:apollo",
      data_workspace_id: wsA,
      data_workspace_slug: "ws-finance",
      expires_at: "2026-12-20T14:00:00Z",
    }),
    makeApproval({
      approval_id: "appr-2",
      action_label: "Sortie réseau",
      action_summary: "Appel API partenaire",
      requester_display_name: "Lucas Petit",
      target_scope_label: "project:boreal",
      data_workspace_id: wsB,
      data_workspace_slug: "ws-rh",
      expires_at: null,
    }),
  ];
  const api = { pendingApprovals: async () => makeApprovalPage(items) };
  const ui = mountView("views/ApprovalsView", "ApprovalsView", { api, refreshSignal: 0 }, "fr");
  ui.render();
  await ui.settle();

  const approveBtns = ui.all("approval-approve-btn");
  approveBtns[0].onClick();
  ui.render();
  const recap1 = textOf(ui.get("approval-confirm-recap"));
  assert.ok(recap1.includes("Publication Git"), "recap1 must show action");
  assert.ok(recap1.includes("Claire Moreau"), "recap1 must show requester");
  assert.ok(recap1.includes("Finance"), "recap1 must show workspace");
  assert.ok(recap1.includes("Projet apollo"), "recap1 must show scope");

  ui.get("approval-confirm-dialog").onClose();
  ui.render();
  approveBtns[1].onClick();
  ui.render();
  const recap2 = textOf(ui.get("approval-confirm-recap"));
  assert.ok(recap2.includes("Sortie réseau"));
  assert.ok(recap2.includes("Lucas Petit"));
  assert.ok(recap2.includes("RH"));
  assert.ok(recap2.includes("Projet boreal"));
  assert.notEqual(recap1, recap2, "two distinct requests must render distinct confirmation recaps");
});

test("AUI-1557, AUI-1561, AUI-1562, AUI-1563, AUI-1564 (P2/P3): retry loading state, singular/plural malformed copy, RBAC-gated egress CTA, requested-at history label, FR workspace labels", async () => {
  // AUI-1557: Retry reactivates loading & avoids flashing empty state before deferred reply
  let attempt = 0;
  let resolveRetry;
  const apiRetry = {
    pendingApprovals: () => {
      attempt += 1;
      if (attempt === 1) return Promise.reject(new Error("Down"));
      return new Promise((r) => { resolveRetry = r; });
    },
  };
  const uiRetry = mountView("views/ApprovalsView", "ApprovalsView", { api: apiRetry, refreshSignal: 0 }, "fr");
  uiRetry.render();
  await uiRetry.settle();
  const retryBtn = uiRetry.nodes.find((n) => n.onClick && textOf(n).trim() === uiRetry.t("retry"));
  assert.ok(retryBtn);
  retryBtn.onClick();
  // Second immediate click while loading must not start overlapping load
  retryBtn.onClick();
  uiRetry.render();
  assert.equal(attempt, 2, "concurrent retry clicks must not overlap");
  assert.ok(uiRetry.nodes.some((n) => n.tag === "TableSkeleton"), "retry must show loading skeleton");
  assert.ok(!uiRetry.text.includes(uiRetry.t("noApprovalsTitle")), "retry must not flash empty state");
  resolveRetry(makeApprovalPage([makeApproval()]));
  await uiRetry.settle();
  assert.equal(uiRetry.all("approval-pending-card").length, 1);

  // Post-decision background refresh keeps remaining pending approvals mounted (no skeleton flash wiping sibling cards)
  let resolvePostDecisionReload;
  let postDecisionCalls = 0;
  const apiTwo = {
    pendingApprovals: () => {
      postDecisionCalls += 1;
      if (postDecisionCalls === 1) {
        return Promise.resolve(
          makeApprovalPage([
            makeApproval({ approval_id: "appr-first", action_summary: "Première demande" }),
            makeApproval({ approval_id: "appr-second", action_summary: "Seconde demande" }),
          ]),
        );
      }
      return new Promise((r) => {
        resolvePostDecisionReload = r;
      });
    },
    decideApproval: async (id, req) => ({
      version: 1,
      approval_id: id,
      decision: req.decision,
      decided_at: "2026-12-21T08:30:00Z",
      audit_event_id: secondUuid,
      audit_hash: "sha256:" + "d".repeat(64),
    }),
  };
  const uiTwo = mountView("views/ApprovalsView", "ApprovalsView", { api: apiTwo, refreshSignal: 0 }, "fr");
  uiTwo.render();
  await uiTwo.settle();
  assert.equal(uiTwo.all("approval-pending-card").length, 2);
  uiTwo.all("approval-approve-btn")[0].onClick();
  uiTwo.render();
  const confirmPromise = uiTwo.get("approval-confirm-dialog").onConfirm();
  await uiTwo.settle(2);
  assert.equal(uiTwo.get("approval-confirm-dialog").open, false, "dialog closes immediately after 200 decide");
  assert.equal(
    uiTwo.all("approval-pending-card").length,
    1,
    "remaining pending card stays visible while post-decision reload is in-flight",
  );
  assert.equal(
    uiTwo.nodes.some((n) => n.tag === "TableSkeleton"),
    false,
    "background refresh on an already-loaded queue must not flash TableSkeleton",
  );
  resolvePostDecisionReload(
    makeApprovalPage([
      makeApproval({ approval_id: "appr-first", status: "approved", action_summary: "Première demande" }),
      makeApproval({ approval_id: "appr-second", status: "pending", action_summary: "Seconde demande" }),
    ]),
  );
  await confirmPromise;
  await uiTwo.settle();
  assert.equal(uiTwo.all("approval-pending-card").length, 1);

  // AUI-1561: Singular vs plural malformed entries in FR and EN
  for (const locale of ["fr", "en"]) {
    for (const count of [1, 2]) {
      const uiM = mountView(
        "views/ApprovalsView",
        "ApprovalsView",
        { api: { pendingApprovals: async () => makeApprovalPage([makeApproval()], count) }, refreshSignal: 0 },
        locale,
      );
      uiM.render();
      await uiM.settle();
      const warn = textOf(uiM.get("approvals-malformed-warning"));
      assert.ok(!warn.includes("(s)") && !warn.includes("(ies)"), `no crude pluralization in ${locale}`);
      if (locale === "fr") {
        assert.ok(count === 1 ? warn.includes("1 demande d’approbation") && warn.includes("a été isolée") : warn.includes("2 demandes d’approbation") && warn.includes("ont été isolées"));
      } else {
        assert.ok(count === 1 ? warn.includes("1 malformed approval entry was") : warn.includes("2 malformed approval entries were"));
      }
    }
  }

  // AUI-1562: Egress CTA gated by context permissions (hidden / read-only / configure)
  const approvalOnlyCtx = makeAdminCtx(["approve_launch"], {
    launch_approve: ["granted", "organization", "available"],
  });
  const egressReadCtx = makeAdminCtx(["approve_launch", "read_metadata"], {
    launch_approve: ["granted", "organization", "available"],
    egress_policies_read: ["granted", "organization", "available"],
  });
  const egressAdminCtx = makeAdminCtx(["approve_launch", "approve_egress"], {
    launch_approve: ["granted", "organization", "available"],
    egress_grant_approve: ["granted", "organization", "available"],
  });

  const uiNoEgress = mountView(
    "views/ApprovalsView",
    "ApprovalsView",
    {
      api: { context: approvalOnlyCtx, pendingApprovals: async () => makeApprovalPage([]) },
      refreshSignal: 0,
      onNavigate: () => {},
    },
    "fr",
  );
  uiNoEgress.render();
  await uiNoEgress.settle();
  assert.equal(uiNoEgress.get("approvals-empty-egress-btn"), undefined, "approval-only context must not see egress CTA");

  const uiReadEgress = mountView(
    "views/ApprovalsView",
    "ApprovalsView",
    {
      api: { context: egressReadCtx, pendingApprovals: async () => makeApprovalPage([]) },
      refreshSignal: 0,
      onNavigate: () => {},
    },
    "fr",
  );
  uiReadEgress.render();
  await uiReadEgress.settle();
  assert.ok(textOf(uiReadEgress.get("approvals-empty-egress-btn")).includes("Consulter"), "read-only egress qualifies view vs configure");

  const uiEditEgress = mountView(
    "views/ApprovalsView",
    "ApprovalsView",
    {
      api: { context: egressAdminCtx, pendingApprovals: async () => makeApprovalPage([]) },
      refreshSignal: 0,
      onNavigate: () => {},
    },
    "fr",
  );
  uiEditEgress.render();
  await uiEditEgress.settle();
  assert.ok(textOf(uiEditEgress.get("approvals-empty-egress-btn")).includes("Configurer"));

  // AUI-1564 + AUI-1563: History date column says "Demandé le" / "Requested at" and FR workspace filter says "Espace :"
  const wsId = "11111111-1111-4111-8111-111111111111";
  const uiHist = mountView(
    "views/ApprovalsView",
    "ApprovalsView",
    {
      api: {
        pendingApprovals: async () =>
          makeApprovalPage([makeApproval({ status: "approved", data_workspace_id: wsId, data_workspace_slug: "ws-ops" })]),
      },
      refreshSignal: 0,
    },
    "fr",
  );
  uiHist.render();
  await uiHist.settle();
  assert.ok(uiHist.nodes.some((n) => n.tag === "th" && textOf(n).trim() === "Demandé le"), "history column header must state 'Demandé le'");
  assert.ok(textOf(uiHist.get("approvals-workspace-filter-bar")).includes("Espace :"), "AUI-1563 FR filter label");
  assert.ok(!textOf(uiHist.get("approvals-workspace-filter-bar")).includes("Workspace:"), "AUI-1563 no English Workspace in FR");
});

// ===========================================================================
// 2. UsersView (P1: AUI-1637, AUI-1643 + P2/P3)
// ===========================================================================

test("AUI-1637 (P1) & AUI-1638 (P2): UsersView binds operation_id to exact draft key, never reuses across members, and avoids stale membership read after receipt", async () => {
  const mA = makeMember(1, { display_name: "Alice" });
  const mB = makeMember(2, { display_name: "Bruno" });
  const ctx = makeAdminCtx(["read_metadata", "read_content", "export", "manage_memberships", "read_memberships"]);
  const changes = [];
  let membershipReads = 0;
  let contextChangedCount = 0;

  const api = {
    memberships: async () => {
      membershipReads += 1;
      return { items: [mA, mB], next_cursor: null };
    },
    changeMembership: async (id, body) => {
      changes.push({ id, ...body });
      if (changes.length === 1) {
        throw new HumanApiError(503, "identity_unavailable", "Temporary outage", "retry");
      }
      return {
        version: 1,
        operation_id: body.operation_id,
        membership_id: id,
        membership_revision: "4",
        authorization_revision: "9",
        audit_seq: "42",
      };
    },
  };

  const ui = mountView(
    "views/UsersView",
    "UsersView",
    { api, context: ctx, refreshSignal: 0, onContextChanged: () => { contextChangedCount += 1; } },
    "fr",
  );
  ui.render();
  await ui.settle();
  assert.equal(membershipReads, 1);

  // Edit member A: toggle export on -> save fails with 503 (uncertain)
  const editBtns = ui.all("users-edit-btn");
  editBtns[0].onClick();
  ui.render();
  const checkboxes = () => ui.nodes.filter((n) => n.tag === "input" && n.type === "checkbox");
  checkboxes()[2].onChange({ target: { checked: true } }); // export
  ui.render();

  const saveBtn = () => ui.nodes.find((n) => n.tag === "Button" && textOf(n).trim() === ui.t("saveChanges"));
  await saveBtn().onClick();
  await ui.settle();
  assert.equal(changes.length, 1);
  const opIdA = changes[0].operation_id;
  assert.ok(ui.get("users-edit-uncertain-notice"), "uncertain failure must present uncertain-outcome notice");

  // Cancel editing A and open editing B -> MUST NOT reuse opIdA!
  const cancelBtn = ui.nodes.find((n) => n.tag === "Button" && textOf(n).trim() === ui.t("cancel"));
  cancelBtn.onClick();
  await ui.settle();
  const readsBeforeB = membershipReads;

  ui.all("users-edit-btn")[1].onClick();
  ui.render();
  checkboxes()[2].onChange({ target: { checked: true } }); // export on B
  ui.render();
  await saveBtn().onClick();
  await ui.settle();
  assert.equal(changes.length, 2);
  assert.equal(changes[1].id, mB.membership_id);
  assert.notEqual(changes[1].operation_id, opIdA, "AUI-1637: editing member B MUST NOT reuse member A operation_id");
  assert.equal(contextChangedCount, 1, "AUI-1638: onContextChanged must be invoked after receipt");
  assert.equal(
    membershipReads,
    readsBeforeB,
    "AUI-1638: must NOT issue a doomed memberships read with superseded context after receipt with authorization_revision",
  );

  // Exact retry on same draft MUST reuse operation_id
  const retryCalls = [];
  const apiExact = {
    memberships: async () => ({ items: [mA], next_cursor: null }),
    changeMembership: async (id, body) => {
      retryCalls.push(body.operation_id);
      if (retryCalls.length === 1) throw new DOMException("Timed out", "TimeoutError");
      return {
        version: 1,
        operation_id: body.operation_id,
        membership_id: id,
        membership_revision: "4",
        authorization_revision: "10",
        audit_seq: "43",
      };
    },
  };
  const uiExact = mountView("views/UsersView", "UsersView", { api: apiExact, context: ctx, refreshSignal: 0, onContextChanged: () => {} }, "fr");
  uiExact.render();
  await uiExact.settle();
  uiExact.all("users-edit-btn")[0].onClick();
  uiExact.render();
  uiExact.nodes.filter((n) => n.tag === "input" && n.type === "checkbox")[2].onChange({ target: { checked: true } });
  uiExact.render();
  const saveExact = () => uiExact.nodes.find((n) => n.tag === "Button" && textOf(n).trim() === uiExact.t("saveChanges"));
  await saveExact().onClick();
  await uiExact.settle();
  await saveExact().onClick();
  await uiExact.settle();
  assert.equal(retryCalls.length, 2);
  assert.equal(retryCalls[1], retryCalls[0], "AUI-1637: exact retry of identical draft MUST reuse operation_id");
});

test("AUI-1643 (P1): UsersView requires explicit targeted confirmation when draft removes all access and allows returning to draft without write", async () => {
  const m = makeMember(1, { display_name: "Camille", capabilities: ["read_metadata"], active: true });
  const ctx = makeAdminCtx(["read_metadata", "read_content", "manage_memberships", "read_memberships"]);
  let writes = 0;
  const api = {
    memberships: async () => ({ items: [m], next_cursor: null }),
    changeMembership: async (_id, body) => {
      writes += 1;
      return { version: 1, operation_id: body.operation_id, membership_id: m.membership_id, membership_revision: "4", authorization_revision: "5", audit_seq: "7" };
    },
  };

  const ui = mountView("views/UsersView", "UsersView", { api, context: ctx, refreshSignal: 0, onContextChanged: () => {} }, "fr");
  ui.render();
  await ui.settle();

  ui.get("users-edit-btn").onClick();
  ui.render();

  // Deactivate active member -> removesAllAccess === true
  const toggle = ui.nodes.find((n) => n.tag === "ToggleSwitch");
  toggle.onCheckedChange(false);
  ui.render();
  assert.ok(ui.get("users-edit-removes-all-warning"), "warning must appear when deactivating member");

  // First click on Save opens confirmation step WITHOUT sending API mutation
  const saveBtn = ui.nodes.find((n) => n.tag === "Button" && textOf(n).trim() === ui.t("saveChanges"));
  await saveBtn.onClick();
  ui.render();
  assert.equal(writes, 0, "first click on removesAllAccess must NOT write immediately");
  assert.ok(ui.get("users-confirm-remove-all-panel"), "targeted confirmation summary panel must be displayed");

  // Back to draft returns cleanly without writing
  ui.get("users-confirm-remove-all-back").onClick();
  ui.render();
  assert.equal(writes, 0);
  assert.equal(ui.get("users-confirm-remove-all-panel"), undefined);

  // Confirming the second step performs the write
  ui.nodes.find((n) => n.tag === "Button" && textOf(n).trim() === ui.t("saveChanges")).onClick();
  ui.render();
  await ui.get("users-confirm-remove-all-submit").onClick();
  await ui.settle();
  assert.equal(writes, 1, "targeted confirmation executes the write");
});

test("AUI-1636, AUI-1639, AUI-1640, AUI-1642, AUI-1644, AUI-1645, AUI-3006, AUI-1641 (P2/P3): UsersView search clear, page counts, query hints, reactivation reasons, in-flight lock, restorable current cap, mobile wrap, localized details", async () => {
  const mInactive = makeMember(1, {
    display_name: "Jean-Baptiste Très-Long-Nom-De-Famille-Composée",
    capabilities: ["read_worker_registry", "read_metadata"],
    active: false,
  });
  const mActive = makeMember(2, {
    display_name: "Sophie Laurent",
    capabilities: ["read_worker_registry", "read_metadata"],
    active: true,
    principal: { kind: "human_oidc", issuer: "https://idp.example.test", subject: "sophie-1" },
  });
  const ctx = makeAdminCtx(["read_metadata", "read_content", "manage_memberships", "read_memberships"]);
  const queries = [];
  let resolveSave;
  const api = {
    memberships: async (_cursor, _signal, q = "") => {
      queries.push(q);
      return { items: [mInactive, mActive], next_cursor: "ab".repeat(16) };
    },
    changeMembership: () => new Promise((r) => { resolveSave = r; }),
  };

  const ui = mountView("views/UsersView", "UsersView", { api, context: ctx, refreshSignal: 0, onContextChanged: () => {} }, "fr");
  ui.render();
  await ui.settle();

  // AUI-1639: Page-scoped status counts indicator
  assert.ok(ui.get("users-page-counts-scope"), "must label status counts as page-scoped");
  assert.ok(textOf(ui.get("users-page-counts-scope")).includes("Sur cette page"));

  // AUI-3006: Mobile wrap classes on member identity cell
  const userCell = ui.nodes.find((n) => n.tag === "td" && n["data-label"] === ui.t("userColumn"));
  const innerHtmlProps = collectNodes(userCell.children);
  assert.ok(innerHtmlProps.some((n) => typeof n.className === "string" && n.className.includes("min-w-0") && n.className.includes("flex-1")), "AUI-3006: outer identity group needs min-w-0 flex-1");
  const nameSpan = innerHtmlProps.find((n) => n.title === mInactive.display_name);
  assert.ok(nameSpan && !nameSpan.className.includes("truncate") && nameSpan.className.includes("break-words"), "AUI-3006: name must wrap cleanly without truncate overflow");

  // AUI-1641 (regression): Localized labels in FR for both local and OIDC principals
  const detailBtns = ui.nodes.filter((n) => n.tag === "TechDetailsButton");
  assert.ok(detailBtns[0].entries.some((e) => e.label === "Identifiant de compte"));
  assert.ok(detailBtns[1].entries.some((e) => e.label === "Émetteur OIDC"));

  // AUI-1640: 64 chars valid vs 65 chars invalid with length explanation & aria-invalid
  const searchInput = () => ui.get("users-search-input");
  searchInput().onChange({ target: { value: "a".repeat(64) } });
  ui.render();
  assert.equal(ui.get("users-search-hint"), undefined, "64 chars is valid");
  searchInput().onChange({ target: { value: "a".repeat(65) } });
  ui.render();
  assert.ok(textOf(ui.get("users-search-hint")).includes("64"), "65 chars hint must mention 64-char bound");
  assert.equal(searchInput()["aria-invalid"], true);

  // AUI-1636: Server search applied, then clearing search input clears position.query & reloads page 1
  searchInput().onChange({ target: { value: "Sophie" } });
  ui.render();
  const serverBtn = ui.nodes.find((n) => n.tag === "Button" && textOf(n).trim() === "Rechercher sur le contrôle");
  serverBtn.onClick();
  await ui.settle();
  assert.equal(queries.at(-1), "Sophie");
  assert.ok(ui.get("users-active-server-query"), "active server filter badge must be visible");
  searchInput().onChange({ target: { value: "" } });
  await ui.settle();
  assert.equal(queries.at(-1), "", "AUI-1636: clearing text input must clear active server search");

  // AUI-1642: Reactivating inactive member with control_only cap explains WHICH row to uncheck & links Save button
  ui.all("users-edit-btn")[0].onClick();
  ui.render();
  ui.nodes.find((n) => n.tag === "ToggleSwitch").onCheckedChange(true);
  ui.render();
  const saveBtnLocked = ui.nodes.find((n) => n.tag === "Button" && textOf(n).trim() === ui.t("saveChanges"));
  assert.equal(saveBtnLocked.disabled, true);
  assert.equal(saveBtnLocked["aria-describedby"], "users-edit-problems");
  assert.ok(ui.text.includes("Réservée au contrôle"), "must show control_only reason on the checked capability row blocking reactivation");

  // Close & open active member to test AUI-1645 (unchecking current control-only cap remains restorable) & AUI-1644 (lock during saving)
  ui.nodes.find((n) => n.tag === "Button" && textOf(n).trim() === ui.t("cancel")).onClick();
  ui.render();
  ui.all("users-edit-btn")[1].onClick();
  ui.render();
  const getCheckboxes = () => ui.nodes.filter((n) => n.tag === "input" && n.type === "checkbox");
  // read_worker_registry is index 7 in CAPABILITIES
  assert.equal(getCheckboxes()[7].checked, true);
  assert.equal(getCheckboxes()[7].disabled, false);
  // Also toggle read_content (index 1) on to verify other edits stay intact
  getCheckboxes()[1].onChange({ target: { checked: true } });
  ui.render();
  // Uncheck current control-only capability read_worker_registry -> MUST stay enabled to restore!
  getCheckboxes()[7].onChange({ target: { checked: false } });
  ui.render();
  assert.equal(getCheckboxes()[7].checked, false);
  assert.equal(getCheckboxes()[7].disabled, false, "AUI-1645: unchecked current capability must stay restorable");
  // Restore it -> read_content stays checked!
  getCheckboxes()[7].onChange({ target: { checked: true } });
  ui.render();
  assert.equal(getCheckboxes()[7].checked, true);
  assert.equal(getCheckboxes()[1].checked, true, "AUI-1645: other draft edits must remain intact");
  // Never-held control-only capability read_broker_registry (index 6) MUST stay disabled!
  assert.equal(getCheckboxes()[6].disabled, true);

  // AUI-1644: While saving is in flight, ToggleSwitch and checkboxes are locked
  ui.nodes.find((n) => n.tag === "Button" && textOf(n).trim() === ui.t("saveChanges")).onClick();
  ui.render();
  assert.equal(ui.nodes.find((n) => n.tag === "ToggleSwitch").disabled, true, "AUI-1644: ToggleSwitch locked during save");
  assert.ok(getCheckboxes().every((cb) => cb.disabled === true), "AUI-1644: all checkboxes locked during save");
  resolveSave({ version: 1, operation_id: uuid, membership_id: mActive.membership_id, membership_revision: "4", authorization_revision: "6", audit_seq: "8" });
  await ui.settle();
});

// ===========================================================================
// 3. ConfigurationView (P1: AUI-1706 + P2: AUI-1707..1714)
// ===========================================================================

test("AUI-1706 (P1), AUI-1707, AUI-1708 (P2): honest integrity scope, prerequisite gating, and unmount abort with zero late toast", async () => {
  // AUI-1707: Reader without read_tenant_metadata cannot trigger integrity check
  const configOnlyCtx = makeAdminCtx(["read_configuration"], {
    configuration_read: ["granted", "tenant", "available"],
  });
  let integrityCalls = 0;
  const apiNoMeta = {
    context: configOnlyCtx,
    configuration: async () => makeConfig([{ axis: "storage", key: "backend", value: "sqlite", provenance: "configured" }]),
    adminIntegrity: async () => {
      integrityCalls += 1;
      return makeIntegrity(2);
    },
  };
  const uiNoMeta = mountView("views/ConfigurationView", "ConfigurationView", { api: apiNoMeta, refreshSignal: 0 }, "fr");
  uiNoMeta.render();
  await uiNoMeta.settle();
  assert.equal(uiNoMeta.get("config-verify-integrity-btn"), undefined, "AUI-1707: verify button must not be offered without read_tenant_metadata");
  assert.ok(uiNoMeta.get("config-integrity-unavailable"), "AUI-1707: missing prerequisite must be explained");
  assert.equal(integrityCalls, 0);

  // AUI-1706: Honest scope copy (no misleading claim of archive verification)
  const fullCtx = makeAdminCtx(["read_configuration", "read_tenant_metadata"]);
  const apiFull = {
    context: fullCtx,
    configuration: async () => makeConfig([{ axis: "storage", key: "backend", value: "sqlite", provenance: "configured" }]),
    adminIntegrity: async () => makeIntegrity(2),
  };
  const uiFull = mountView("views/ConfigurationView", "ConfigurationView", { api: apiFull, refreshSignal: 0 }, "fr");
  uiFull.render();
  await uiFull.settle();
  assert.ok(!uiFull.text.includes("et des archives de rétention."), "AUI-1706: subtitle must not claim archive verification");
  await uiFull.get("config-verify-integrity-btn").onClick();
  await uiFull.settle();
  const scopeNote = textOf(uiFull.get("config-integrity-scope-note"));
  assert.ok(scopeNote.includes("registre de rétention") && scopeNote.includes("archives"), "AUI-1706: verdict must separate live/ledger scope from offline archive verification");
  assert.ok(textOf(uiFull.get("config-integrity-result")).includes(uiFull.t("chainValid")), "preserves E2E chainValid copy");

  // AUI-1708: Unmounting aborts in-flight adminIntegrity(signal) and prevents late success/error toasts
  for (const outcome of ["resolve", "reject"]) {
    let capturedSignal;
    let settleFn;
    const apiSlow = {
      context: fullCtx,
      configuration: async () => makeConfig([]),
      adminIntegrity: (signal) => {
        capturedSignal = signal;
        return new Promise((res, rej) => {
          settleFn = () => (outcome === "resolve" ? res(makeIntegrity(0)) : rej(new Error("Late fail")));
        });
      },
    };
    const uiSlow = mountView("views/ConfigurationView", "ConfigurationView", { api: apiSlow, refreshSignal: 0 }, "fr");
    uiSlow.render();
    await uiSlow.settle();
    uiSlow.get("config-verify-integrity-btn").onClick();
    uiSlow.render();
    assert.ok(capturedSignal, "AUI-1708: adminIntegrity must receive an AbortSignal");
    uiSlow.close();
    assert.equal(capturedSignal.aborted, true, "AUI-1708: unmount must abort in-flight integrity request");
    settleFn();
    await setImmediate();
    await setImmediate();
    assert.equal(uiSlow.toasts.success.length, 0, "AUI-1708: zero late success toast after unmount");
    assert.equal(uiSlow.toasts.error.length, 0, "AUI-1708: zero late error toast after unmount");
  }
});

test("AUI-1709, AUI-1710, AUI-1711, AUI-1712, AUI-1713, AUI-1714 (P2): unknown k8s cap, empty/stale axis, provenance, localized codes, wrapped categories, URL restore", async () => {
  await withFakeBrowser("/configuration?axis=storage&diag=1", async ({ window: fakeWin }) => {
    const entries = [
      { axis: "storage", key: "tls_profile", value: "tls_required", provenance: "derived" },
      { axis: "egress", key: "mode", value: "default_deny", provenance: "default" },
      { axis: "providers", key: "availability", value: "deterministic_only", provenance: "configured" },
      { axis: "runtime", key: "declared_runtime_kinds", value: "docker", provenance: "declared" },
      { axis: "runtime", key: "kubernetes_held_create", value: "configured", provenance: "unknown" },
      { axis: "identity", key: "oidc_close_debt", value: "clear", provenance: "derived" },
    ];
    let currentEntries = entries;
    const api = {
      configuration: async () => makeConfig(currentEntries),
    };

    // AUI-1709 + AUI-1714: capabilities=null keeps kubernetes_held_create & restores axis=storage + diag=1
    const ui = mountView("views/ConfigurationView", "ConfigurationView", { api, capabilities: null, refreshSignal: 0 }, "fr");
    ui.render();
    await ui.settle();
    assert.ok(ui.get("config-capabilities-unknown-note"), "AUI-1709: must signal unconfirmed capabilities");
    const advBtn = ui.nodes.find((n) => n.tag === "button" && n["aria-expanded"] !== undefined);
    assert.equal(advBtn["aria-expanded"], true, "AUI-1714: showAdvanced restored from ?diag=1");

    // Switch to All categories to inspect all entries, provenance & translations
    const allBtn = ui.nodes.find((n) => n.tag === "button" && textOf(n).trim() === ui.t("allCategories"));
    allBtn.onClick();
    ui.render();
    assert.ok(ui.text.includes("Création Kubernetes réservée"), "AUI-1709: kubernetes_held_create preserved when capabilities unknown");
    // AUI-1712: Real backend codes translated cleanly in FR
    assert.ok(ui.text.includes("TLS requis"), "AUI-1712: tls_required translated in FR");
    assert.ok(ui.text.includes("Refus par défaut"), "AUI-1712: default_deny translated in FR");
    assert.ok(ui.text.includes("Déterministe uniquement"), "AUI-1712: deterministic_only translated in FR");
    assert.ok(!ui.text.includes("tls required") && !ui.text.includes("default deny") && !ui.text.includes("deterministic only"));
    // AUI-1711: All 5 provenances rendered
    for (const prov of ["Dérivé", "Par défaut", "Configuré", "Déclaré", "Inconnue"]) {
      assert.ok(ui.text.includes(prov), `AUI-1711: provenance '${prov}' must be displayed`);
    }
    // AUI-1713 (regression): axis buttons live in a flex-wrap container outside CardHeader action
    const settingsHeader = ui.nodes.find((n) => n.tag === "CardHeader" && n.title === ui.t("settingsTitle"));
    assert.equal(settingsHeader.action, undefined, "AUI-1713: category filters must not be crammed into CardHeader action");

    // Explicitly disabled k8s hides kubernetes_held_create without unknown note
    ui.render({ capabilities: { features: { kubernetes_enabled: false } } });
    assert.equal(ui.get("config-capabilities-unknown-note"), undefined);
    assert.ok(!ui.text.includes("Création Kubernetes réservée"));

    // Toggle advanced off -> URL removes diag=1
    advBtn.onClick();
    ui.render();
    assert.ok(!fakeWin.location.search.includes("diag=1"), "AUI-1714: diag param cleared when collapsed");

    // AUI-1710: Empty configuration displays explicit empty state & stale URL axis resets to all
    currentEntries = [];
    ui.render({ refreshSignal: 1 });
    await ui.settle();
    assert.ok(ui.get("config-entries-empty"), "AUI-1710: empty settings list must render explicit empty state");
    ui.close();
  });

  // AUI-1710: Stale ?axis=obsolete resets automatically when available entries don't include that axis
  await withFakeBrowser("/configuration?axis=obsolete_axis", async () => {
    const apiStale = {
      configuration: async () => makeConfig([{ axis: "storage", key: "backend", value: "sqlite", provenance: "configured" }]),
    };
    const uiStale = mountView("views/ConfigurationView", "ConfigurationView", { api: apiStale, capabilities: null, refreshSignal: 0 }, "fr");
    uiStale.render();
    await uiStale.settle();
    assert.ok(uiStale.text.includes("SQLite"), "AUI-1710: stale axis filter must reset to 'all' so entries remain visible");
    uiStale.close();
  });
});

// ===========================================================================
// 4. UsageView (P1: AUI-1715 + P2/P3: AUI-1716..1721)
// ===========================================================================

test("AUI-1715 (P1) & AUI-1716 (P2): periodic refresh keeps Quota card & proof drawer mounted and never inserts TableSkeleton over retained data", async () => {
  const ctx = makeAdminCtx();
  let quotaStep = 0;
  let usageStep = 0;
  let resolveQuota2;
  let resolveUsage2;
  const w1 = "50000000-0000-4000-8000-000000000001";

  const api = {
    readBudgetStopped: false,
    quota: () => {
      quotaStep += 1;
      if (quotaStep === 1) return Promise.resolve(makeQuota("2026-12-20T10:00:00Z"));
      return new Promise((r) => { resolveQuota2 = r; });
    },
    usage: () => {
      usageStep += 1;
      if (usageStep === 1) {
        return Promise.resolve({
          evaluated_at: "2026-12-20T10:00:00Z",
          items: [makeAllocation(1, w1, 5)],
          has_more: false,
          next_cursor: null,
          read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: "2026-12-20T10:00:00Z" },
        });
      }
      return new Promise((r) => { resolveUsage2 = r; });
    },
  };

  const ui = mountView("views/UsageView", "UsageView", { api, context: ctx, refreshSignal: 0 }, "fr");
  ui.render();
  // Initial load with no data yet -> TableSkeleton IS shown
  assert.ok(ui.nodes.some((n) => n.tag === "TableSkeleton"), "initial empty load shows skeleton");
  await ui.settle();
  assert.ok(ui.get("quota-read-at"), "quota card mounted after initial load");
  assert.equal(ui.nodes.some((n) => n.tag === "TableSkeleton"), false);

  // Trigger in-place refresh while both requests hang -> Quota card MUST STAY MOUNTED & NO TableSkeleton!
  ui.render({ refreshSignal: 1 });
  ui.render();
  assert.ok(ui.get("quota-read-at"), "AUI-1715: Quota card must stay mounted during refresh so open TechDetailsButton does not close");
  const quotaCardHeader = ui.nodes.find((n) => n.tag === "CardHeader" && n.title === ui.t("quotasTitle"));
  assert.ok(quotaCardHeader?.action?.props?.subtitle?.includes(ui.t("loading")), "AUI-1715: quota drawer receives refresh status subtitle");
  assert.equal(ui.nodes.some((n) => n.tag === "TableSkeleton"), false, "AUI-1716: must NOT insert TableSkeleton above retained data on refresh");

  // Context switch wipes quota immediately fail-closed
  resolveQuota2(makeQuota("2026-12-20T10:01:00Z"));
  resolveUsage2({ evaluated_at: "2026-12-20T10:01:00Z", items: [], has_more: false, next_cursor: null, read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: "2026-12-20T10:01:00Z" } });
  await ui.settle();
  const nextCtx = { ...ctx, id: "e".repeat(64) };
  ui.render({ context: nextCtx });
  ui.render();
  assert.equal(ui.get("quota-read-at"), undefined, "AUI-1715: context/rights change must withdraw quota card immediately");
});

test("AUI-1717, AUI-1718, AUI-1719, AUI-1720, AUI-1721 (P2/P3): page-scoped sort, stable worker ref, disabled select, history state without cursor leak & localized proofs", async () => {
  await withFakeBrowser("/usage?limit=10&sort=duration_ns:desc", async ({ window: fakeWin }) => {
    const ctx = makeAdminCtx();
    const wA = "50000000-0000-4000-8000-0000000000aa";
    const wB = "50000000-0000-4000-8000-0000000000bb";
    const nextCursor = "ab".repeat(16);
    const receivedCalls = [];
    let navState = { limit: 50, cursors: [null] };
    let expireCursor = false;

    const api = {
      readBudgetStopped: false,
      quota: async () => makeQuota(),
      usage: async (cursor, _signal, limit) => {
        receivedCalls.push({ cursor, limit });
        if (expireCursor && cursor) {
          throw new HumanApiError(400, "invalid_cursor", "Cursor expired", "retry");
        }
        return {
          evaluated_at: "2026-12-20T10:00:00Z",
          items: cursor
            ? [makeAllocation(3, wA, 9)]
            : [makeAllocation(1, wA, 2), makeAllocation(2, wB, 8), makeAllocation(4, wA, 4)],
          has_more: !cursor,
          next_cursor: cursor ? null : nextCursor,
          read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: "2026-12-20T10:00:00Z" },
        };
      },
    };

    const ui = mountView(
      "views/UsageView",
      "UsageView",
      {
        api,
        context: ctx,
        refreshSignal: 0,
        navigation: navState,
        onNavigationChange: (next) => {
          navState = next;
        },
      },
      "en",
    );
    ui.render();
    await ui.settle();
    // Mirror controlled React parent commit of onNavigationChange({ limit: 10, cursors: [null] }) (BARB2-281)
    ui.render({ navigation: navState });

    // AUI-1720: Controlled initial mount restores ?limit=10 from URL on F5!
    assert.equal(receivedCalls[0].limit, 10, "AUI-1720: F5 reload must restore limit=10 from URL even when controlled");
    assert.equal(navState.limit, 10);

    // AUI-1717: Sort scope explicitly declared as page-only
    assert.ok(ui.get("usage-sort-scope-note"), "AUI-1717: page-scoped sort caption must be displayed");
    const durBtn = ui.nodes.find((n) => n.tag === "button" && textOf(n).startsWith(ui.t("durationColumn") + " "));
    assert.ok(durBtn["aria-label"]?.includes("this page"), "AUI-1717: sort button aria-label must state 'this page'");

    // AUI-1718: Column 0 header in EN is "Run" (not "Worker"), and Worker ref column groups repeated allocations of wA identically
    assert.ok(ui.nodes.some((n) => n.tag === "th" && textOf(n).trim() === "Run"), "AUI-1718: EN first column header must be 'Run'");
    const refs = ui.all("usage-worker-ref").map((n) => textOf(n).trim());
    assert.equal(refs.length, 3);
    // Sorted by duration_ns desc -> items order: [wB (8s), wA (4s), wA (2s)]
    assert.equal(refs[1], refs[2], "AUI-1718: repeated allocations of same worker MUST share identical stable reference");
    assert.notEqual(refs[0], refs[1], "AUI-1718: distinct workers must have distinct references");
    assert.ok(!refs.some((r) => r.includes(wA)), "AUI-1718: facade must never expose raw full UUID");

    // AUI-1720: Next page pushes context-scoped history state WITHOUT leaking cursor in URL, and Back restores page 1
    ui.get("usage-page-next").onClick();
    await ui.settle();
    ui.render({ navigation: navState });
    assert.equal(navState.cursors.length, 2);
    assert.ok(!fakeWin.location.search.includes(nextCursor), "AUI-1720: opaque cursor MUST NEVER appear in URL");
    assert.ok(fakeWin.history.state?.usagePosition, "AUI-1720: pagination must push context-scoped history state");

    // Press Back -> restores Page 1 cleanly!
    fakeWin.history.back();
    await ui.settle();
    ui.render({ navigation: navState });
    assert.equal(navState.cursors.length, 1, "AUI-1720: browser Back must return to page 1");

    // Expired cursor recovery (400 invalid_cursor) offers Return to first page
    expireCursor = true;
    ui.get("usage-page-next").onClick();
    await ui.settle();
    assert.ok(ui.get("usage-expired-cursor-reset"), "AUI-1720: expired cursor must offer explicit return to page 1");

    // AUI-1719: page-size select has native disabled when loading
    ui.close();
    const uiFr = mountView("views/UsageView", "UsageView", { api: { quota: async () => makeQuota(), usage: () => new Promise(() => {}) }, context: ctx, refreshSignal: 0 }, "fr");
    uiFr.render();
    assert.equal(uiFr.get("usage-page-size").disabled, true, "AUI-1719: select must be natively disabled during loading");
    // AUI-1721 (regression): FR proof drawers localized
    uiFr.close();
    const uiProof = mountView("views/UsageView", "UsageView", { api: { quota: async () => makeQuota(), usage: async () => ({ evaluated_at: "2026-12-20T10:00:00Z", items: [makeAllocation(1, wA)], has_more: false, next_cursor: null, read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: "2026-12-20T10:00:00Z" } }) }, context: ctx, refreshSignal: 0 }, "fr");
    uiProof.render();
    await uiProof.settle();
    const techBtns = uiProof.nodes.filter((n) => n.tag === "TechDetailsButton");
    assert.ok(techBtns.some((b) => b.entries?.some((e) => e.label === "Identifiant de reçu")), "AUI-1721: FR receipt label");
    assert.ok(techBtns.some((b) => b.entries?.some((e) => e.label === "Identifiant de conteneur")), "AUI-1721: FR container label");
    uiProof.close();
  });
});
