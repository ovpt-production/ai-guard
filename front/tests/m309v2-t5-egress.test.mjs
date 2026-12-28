// Track T5 (Egress & Policy Wizard — M309v2):
// Comprehensive unit & component tests covering all 43 in-scope T5 findings
// (3 P1: AUI-4416, AUI-4417, AUI-4422; 23 P2; 17 P3; AUI-4104 is in App.tsx outside T5 file scope).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { formatEgressScopeLabel, resolveEgressPresets } from "../src/components/egress/egress-ui-helpers.ts";
import { catalogue, context, secondUuid, tenantScope, uuid } from "./human-fixtures.mjs";

const _open = [];
afterEach(() => {
  while (_open.length) _open.pop().close();
});

const NOW_ISO = "2026-12-27T14:00:00Z";
const EARLIER_ISO = "2026-12-27T12:00:00Z";
const THIRD_UUID = "33333333-3333-4333-8333-333333333333";
const RECEIPT = { request_id: uuid, audit_event_id: secondUuid, received_at: NOW_ISO };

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

function getCompiled(relPath) {
  const file = new URL(`../src/${relPath}.tsx`, import.meta.url);
  const src = readFileSync(file, "utf8");
  const cached = COMPILED_CACHE.get(relPath);
  if (cached && cached.src === src) return cached.fn;
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const fn = compileFunction(outputText, ["exports", "require"]);
  COMPILED_CACHE.set(relPath, { src, fn });
  return fn;
}

function collectNodes(node, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out);
    return out;
  }
  if (!node || typeof node !== "object") return out;
  if (typeof node.type === "function") {
    const rendered = node.type(node.props ?? {});
    return collectNodes(rendered, out);
  }
  if (node.props) {
    out.push({
      ...node.props,
      tag: typeof node.type === "string" ? node.type : String(node.type),
      key: node.key,
    });
    for (const slot of ["title", "subtitle", "description", "action", "footer", "icon", "children"]) {
      if (node.props[slot] !== undefined) collectNodes(node.props[slot], out);
    }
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mountComponent(relPath, exportName, initialProps, initialLocale = "fr") {
  const file = new URL(`../src/${relPath}.tsx`, import.meta.url);
  const require = createRequire(file);
  const compiled = getCompiled(relPath);

  const slots = [];
  const effects = [];
  const toasts = [];
  let cursor = 0;
  let idSeq = 0;
  let props = { ...initialProps };
  let locale = initialLocale;

  const setLocaleFn = (next) => {
    locale = next;
  };
  const i18nByLocale = {
    fr: { locale: "fr", t: (k) => I18N_MESSAGES.fr[k] ?? k, setLocale: setLocaleFn },
    en: { locale: "en", t: (k) => I18N_MESSAGES.en[k] ?? k, setLocale: setLocaleFn },
  };
  const makeI18n = () => i18nByLocale[locale];

  function useState(initial) {
    const i = cursor++;
    if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
    return [
      slots[i],
      (next) => {
        slots[i] = typeof next === "function" ? next(slots[i]) : next;
      },
    ];
  }
  function useMemo(fn, deps) {
    const cell = useState({})[0];
    if (!deps || !cell.deps || deps.length !== cell.deps.length || deps.some((d, j) => !Object.is(d, cell.deps[j]))) {
      cell.deps = deps;
      cell.value = fn();
    }
    return cell.value;
  }
  const hooks = {
    memo: (fn) => fn,
    useState,
    useMemo,
    useId: () => useState(() => `id-${++idSeq}`)[0],
    useRef: (v) => useState({ current: v })[0],
    useCallback: (fn, deps) => useMemo(() => fn, deps),
    useEffect: (fn, deps) => {
      const slot = useState({})[0];
      useMemo(() => {
        effects.push(() => {
          slot.stop?.();
          slot.stop = fn();
        });
      }, deps);
    },
  };

  const uiStubs = new Proxy({}, { get: (_, k) => String(k) });
  const radixStubs = {
    Tabs: new Proxy({}, { get: (_, k) => `Tabs.${String(k)}` }),
    DropdownMenu: new Proxy({}, { get: (_, k) => `DropdownMenu.${String(k)}` }),
  };
  const toastStub = {
    success: (m) => toasts.push({ kind: "success", msg: m }),
    error: (m) => toasts.push({ kind: "error", msg: m }),
    info: (m) => toasts.push({ kind: "info", msg: m }),
    warning: (m) => toasts.push({ kind: "warning", msg: m }),
  };

  const exportsObj = {};
  compiled(exportsObj, (spec) => {
    if (spec === "react") return hooks;
    if (spec === "lucide-react" || spec === "recharts") return uiStubs;
    if (spec.endsWith("i18n/index.tsx")) return { useI18n: () => makeI18n() };
    if (spec.endsWith("Toast.tsx")) return { useToast: () => toastStub };
    if (spec.endsWith("RadixPrimitives.tsx")) return radixStubs;
    if (spec.endsWith(".tsx")) return uiStubs;
    return require(spec);
  });

  const Comp = exportsObj[exportName];
  assert.equal(typeof Comp, "function", `Component ${exportName} not found in ${relPath}`);

  function render(nextProps) {
    if (nextProps) props = { ...props, ...nextProps };
    cursor = 0;
    const tree = Comp(props);
    const nodes = collectNodes(tree);
    for (const eff of effects.splice(0)) eff();
    return nodes;
  }

  const handle = {
    toasts,
    render,
    setLocale(next) {
      locale = next;
      return render();
    },
    async settle(rounds = 3) {
      let nodes = render();
      for (let i = 0; i < rounds; i += 1) {
        await setImmediate();
        nodes = render();
      }
      return nodes;
    },
    close() {
      for (const cell of slots) {
        if (cell && typeof cell === "object" && typeof cell.stop === "function") {
          cell.stop();
          cell.stop = undefined;
        }
      }
    },
  };
  _open.push(handle);
  return handle;
}

function makeMockWindow(initialUrl) {
  const listeners = new Map();
  const historyStack = [{ url: initialUrl }];
  let historyIdx = 0;
  return {
    historyStack,
    get historyIdx() {
      return historyIdx;
    },
    location: {
      protocol: "https:",
      get href() {
        return `https://guard.local${historyStack[historyIdx].url}`;
      },
      get search() {
        const u = historyStack[historyIdx].url;
        const q = u.indexOf("?");
        return q >= 0 ? u.slice(q) : "";
      },
      get pathname() {
        const u = historyStack[historyIdx].url;
        const q = u.indexOf("?");
        return q >= 0 ? u.slice(0, q) : u;
      },
      get hash() {
        return "";
      },
    },
    history: {
      state: null,
      pushState(_state, _title, nextUrl) {
        historyStack.splice(historyIdx + 1);
        historyStack.push({ url: String(nextUrl) });
        historyIdx = historyStack.length - 1;
      },
      replaceState(_state, _title, nextUrl) {
        historyStack[historyIdx] = { url: String(nextUrl) };
      },
    },
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchPopState(targetIdx) {
      historyIdx = targetIdx;
      for (const fn of listeners.get("popstate") ?? []) fn({});
    },
  };
}

function makeSummary(overrides = {}) {
  return {
    version: 1,
    evaluated_at: NOW_ISO,
    active_policies: 1,
    active_grants: 2,
    pending_reviews: 0,
    allowed_attempts: 1,
    denied_attempts: 1,
    direct_drops: 1,
    revoking_policies: 0,
    active_kill_switches: 0,
    default_deny_active: true,
    read_receipt: RECEIPT,
    ...overrides,
  };
}

function makeCoverage(overrides = {}) {
  return {
    version: 1,
    evaluated_at: EARLIER_ISO,
    default_policy: "deny_all",
    enforcement_mode: "broker_proxy_v1",
    broker_proxy: { status: "active", open_channels: 1, last_channel_at: NOW_ISO },
    web_egress_mediator: {
      status: "configured",
      revocation_latency_max_seconds: 30,
      enforces_pinned_ip_dial: true,
      enforces_ssrf_block: true,
    },
    direct_attempt_sensor: {
      status: "observed",
      backend: "linux_netfilter",
      host_platform: "linux",
      observed_drops_total: 0,
      last_observation_at: NOW_ISO,
      honesty_note: "Observed.",
    },
    tls_inspection: { mode: "opaque_connect_tunnel", inspects_payload: false, note: "Opaque tunnel" },
    remote_tools: { web_tools_mediated: true, mcp_remote_mediated: true, uncovered_paths: [] },
    read_receipt: RECEIPT,
    ...overrides,
  };
}

function makePolicy(overrides = {}) {
  return {
    policy_id: "pol-tenant-1",
    session_id: "tenant",
    session_label: "Tenant Astérive",
    owner_display_name: "Claire Moreau",
    revision: "3",
    status: "active",
    default_action: "deny",
    destinations: [{ host: "old.example.org", port: 443, protocol: "https" }],
    updated_at: NOW_ISO,
    expires_at: "2026-12-28T14:00:00Z",
    can_manage: true,
    ...overrides,
  };
}

function makeGrant(overrides = {}) {
  return {
    grant_id: "grant-1",
    source_kind: "policy_scope",
    selector_kind: "tenant",
    session_id: null,
    session_label: "Tenant Astérive",
    revision: "3",
    epoch: "2",
    status: "active",
    destinations: [{ host: "api.github.com", port: 443, protocol: "https" }],
    approver_display_name: "Claire Moreau",
    reason: "Accès GitHub",
    issued_at: NOW_ISO,
    expires_at: "2026-12-28T14:00:00Z",
    revoked_at: null,
    can_revoke: true,
    ...overrides,
  };
}

function makeAttempt(overrides = {}) {
  return {
    attempt_id: "att-1",
    kind: "decision",
    decision_id: "dec-1",
    grant_id: null,
    session_id: uuid,
    session_label: "Tenant Astérive",
    worker_id: "wrk-1",
    destination: "api.github.com:443",
    host: "api.github.com",
    port: 443,
    protocol: "https",
    outcome: "allow",
    reason: "allowed_by_policy",
    policy_source: "tenant_policy",
    connection_status: "connected",
    connection_failure: null,
    bytes_up: 100,
    bytes_down: 200,
    duration_ms: 42,
    ipv4_no_route: null,
    ipv6_no_route: null,
    observed_at: NOW_ISO,
    audit_seq: "43",
    can_approve: true,
    ...overrides,
  };
}

function makeInspection(overrides = {}) {
  return {
    version: 1,
    schema_version: 16,
    scope: { tenant_id: "tenant-a", control_namespace_uuid: uuid },
    selector: { kind: "tenant" },
    head: { presence: "present", revision: 3, epoch: 2, state: "active" },
    tenant_ceiling: { status: "active", revision: 3, epoch: 2, digest: "a".repeat(64) },
    session_resource: "not_applicable",
    observed_at: NOW_ISO,
    coverage: "policy_registry_metadata",
    historical: true,
    ...overrides,
  };
}

function makeAdminContext(opsOverride = null) {
  return {
    ...context("ctx-egress-admin", "administration"),
    operations: catalogue(
      opsOverride ?? {
        egress_policies_read: tenantScope,
        egress_attempts_read: tenantScope,
        egress_grants_read: tenantScope,
        egress_coverage_read: tenantScope,
        egress_summary_read: tenantScope,
        egress_grant_approve: tenantScope,
        egress_grant_revoke: tenantScope,
        resources_read: tenantScope,
      },
    ),
  };
}

function makeReadOnlyContext() {
  return makeAdminContext({
    egress_policies_read: tenantScope,
    egress_attempts_read: tenantScope,
    egress_grants_read: tenantScope,
    egress_coverage_read: tenantScope,
    egress_summary_read: tenantScope,
    resources_read: tenantScope,
  });
}

// ===========================================================================
// 1. P1 — AUI-4416 & AUI-4417: Wizard unlock on reopen during slow parent refresh
//    + exclusive discard prompt & commit-time exit lock
// ===========================================================================

test("AUI-4416 [P1] & AUI-4417 [P1]: wizard never stays locked on reopen during slow onCommitted and locks discard/primary actions mutually", async () => {
  let parentReloadDeferred = deferred();
  let replaceDeferred = null;
  let closeCalls = 0;
  let simCalls = 0;

  const api = {
    simulatePolicy: async (req) => {
      simCalls += 1;
      return {
        version: 1,
        kind: "egress_policy_preview",
        dry_run: true,
        valid: true,
        evaluated_at: NOW_ISO,
        verdict: "allow",
        reason_code: "ok",
        summary_fr: "OK",
        summary_en: "OK",
        checks: [],
        conflicts: [],
        normalized_destinations: req.destinations,
        read_receipt: RECEIPT,
      };
    },
    inspectEgressPolicy: async () => makeInspection({ head: { presence: "absent" } }),
    replaceEgressPolicy: async (req) => {
      if (replaceDeferred) return replaceDeferred.promise;
      return {
        version: 1,
        operation_id: req.operation_id,
        action: "replace",
        selector: req.selector,
        revision: 1,
        policy_digest: "b".repeat(64),
        before_epoch: 0,
        after_epoch: 1,
        state: "active",
        event_id: uuid,
        event_seq: 1,
        event_hash: "c".repeat(64),
        received_at: NOW_ISO,
      };
    },
  };

  const ui = mountComponent("components/EgressPolicyWizardModal", "EgressPolicyWizardModal", {
    open: true,
    onClose: () => {
      closeCalls += 1;
    },
    onSaveDraftOnClose() {},
    onDiscardDraft() {},
    api,
    capabilities: null,
    existingPolicies: [],
    availableSessions: [],
    initialDraft: {
      selector: "tenant",
      destinations: [{ host: "api.github.com", port: 443, protocol: "https" }],
      ttlHours: 24,
    },
    onCommitted: () => parentReloadDeferred.promise,
  });

  let nodes = await ui.settle();
  // Step 1 -> Step 2 -> Step 3 -> Commit (parent reload stays pending!)
  nodes.find((n) => n["data-testid"] === "egress-wizard-simulate-btn").onClick();
  nodes = await ui.settle();
  nodes.find((n) => n["data-testid"] === "egress-wizard-next-btn").onClick();
  nodes = await ui.settle();
  nodes.find((n) => n["data-testid"] === "egress-wizard-confirm-btn").onClick();
  nodes = await ui.settle();
  assert.equal(closeCalls, 1, "wizard closes after commit succeeds");

  // Parent toggles open=false then immediately reopens open=true BEFORE parentReloadDeferred settles!
  ui.render({ open: false });
  nodes = await ui.settle();
  ui.render({ open: true });
  nodes = await ui.settle();

  // AUI-4416: Must NOT remain locked!
  assert.equal(nodes.find((n) => n.dataTestId === "egress-wizard-modal").busy, false, "reopened modal must not be busy");
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-scope-select").disabled, false, "controls must be unlocked");
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-cancel-btn").disabled, false, "cancel must be enabled");
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-simulate-btn").disabled, false, "simulate must be enabled");

  // Second simulation works while old parentReloadDeferred still hasn't resolved!
  const beforeSims = simCalls;
  nodes.find((n) => n["data-testid"] === "egress-wizard-simulate-btn").onClick();
  nodes = await ui.settle();
  assert.equal(simCalls, beforeSims + 1, "second simulation must advance immediately");
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-step-2"));
  parentReloadDeferred.resolve();

  // AUI-4417 part A: On Step 3, opening discard prompt MUST disable primary confirm & back buttons
  nodes.find((n) => n["data-testid"] === "egress-wizard-next-btn").onClick();
  nodes = await ui.settle();
  nodes.find((n) => n["data-testid"] === "egress-wizard-cancel-btn").onClick();
  nodes = ui.render();
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-discard-confirm"));
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-confirm-btn").disabled, true, "confirm disabled while discard prompt open");
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-back-btn").disabled, true, "back disabled while discard prompt open");
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-cancel-btn").disabled, true, "cancel disabled while discard prompt open");

  // Dismiss discard prompt -> start in-flight commit -> modal busy & close blocked
  nodes.find((n) => n["data-testid"] === "egress-wizard-discard-cancel").onClick();
  nodes = ui.render();
  replaceDeferred = deferred();
  const closeBeforeCommit = closeCalls;
  nodes.find((n) => n["data-testid"] === "egress-wizard-confirm-btn").onClick();
  nodes = await ui.settle();
  assert.equal(nodes.find((n) => n.dataTestId === "egress-wizard-modal").busy, true);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-cancel-btn").disabled, true);
  // Trying to trigger modal onClose during committing must be ignored
  nodes.find((n) => n.dataTestId === "egress-wizard-modal").onClose();
  assert.equal(closeCalls, closeBeforeCommit, "dialog close must be blocked while committing");
  replaceDeferred.resolve({
    version: 1,
    operation_id: "op-2",
    action: "replace",
    selector: { kind: "tenant" },
    revision: 2,
    policy_digest: "b".repeat(64),
    before_epoch: 0,
    after_epoch: 1,
    state: "active",
    event_id: uuid,
    event_seq: 2,
    event_hash: "c".repeat(64),
    received_at: NOW_ISO,
  });
  nodes = await ui.settle();
  assert.equal(closeCalls, closeBeforeCommit + 1);
});

// ===========================================================================
// 2. P1 — AUI-4422: Revocation drift reloads new revision's effective destinations
//    (never pairs new revision with old cached destinations)
// ===========================================================================

test("AUI-4422 [P1]: revocation revision drift reloads fresh destinations or marks them explicitly unavailable", async () => {
  let policyRevision = "3";
  let policyDestinations = [{ host: "old.example.org", port: 443, protocol: "https" }];
  const inspectQueue = [];

  const api = {
    egressPolicies: async () => ({
      version: 1,
      evaluated_at: NOW_ISO,
      items: [makePolicy({ revision: policyRevision, destinations: policyDestinations })],
      read_receipt: RECEIPT,
    }),
    egressSummary: async () => makeSummary(),
    resources: async () => ({ items: [], next_cursor: null }),
    inspectEgressPolicy: async () => inspectQueue.shift() ?? makeInspection(),
    revokeEgressPolicy: async () => assert.fail("should not revoke during drift checks"),
  };

  const ui = mountComponent("views/EgressView", "EgressView", {
    api,
    context: makeAdminContext(),
    capabilities: null,
    refreshSignal: 0,
  });
  let nodes = await ui.settle();

  // Open revoke dialog for rev 3 (`old.example.org:443`)
  nodes.find((n) => n["data-testid"] === "egress-revoke-btn").onSelect();
  nodes = ui.render();
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-revoke-target-summary")), /old\.example\.org:443/);

  // Case A: Server moved to rev 4 with NEW destinations AND egressPolicies returns rev 4
  policyRevision = "4";
  policyDestinations = [
    { host: "new-api.example.org", port: 443, protocol: "https" },
    { host: "cdn.example.org", port: 443, protocol: "https" },
  ];
  inspectQueue.push(makeInspection({ head: { presence: "present", revision: 4, epoch: 3, state: "active" } }));
  nodes.find((n) => n.dataTestId === "egress-revoke-dialog").onConfirm();
  nodes = await ui.settle();

  const summaryRev4 = textOf(nodes.find((n) => n["data-testid"] === "egress-revoke-target-summary"));
  assert.match(summaryRev4, /rév\. 4/);
  assert.match(summaryRev4, /new-api\.example\.org:443/);
  assert.match(summaryRev4, /cdn\.example\.org:443/);
  assert.ok(!summaryRev4.includes("old.example.org"), "AUI-4422: old destinations must NEVER appear under new revision");
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-revoke-destinations-unavailable"), undefined);

  // Case B: Server moved to rev 5, but egressPolicies still lags at rev 4 -> MUST NOT show rev 4 destinations under rev 5!
  inspectQueue.push(makeInspection({ head: { presence: "present", revision: 5, epoch: 4, state: "active" } }));
  nodes.find((n) => n.dataTestId === "egress-revoke-dialog").onConfirm();
  nodes = await ui.settle();

  const summaryRev5 = textOf(nodes.find((n) => n["data-testid"] === "egress-revoke-target-summary"));
  assert.match(summaryRev5, /rév\. 5/);
  assert.ok(!summaryRev5.includes("new-api.example.org"), "AUI-4422: stale rev 4 destinations must NOT be paired with rev 5");
  assert.match(summaryRev5, /indisponible/i);
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-revoke-destinations-unavailable"));

  // Once backend list catches up to rev 5, clicking Reload populates fresh rev 5 destinations
  policyRevision = "5";
  policyDestinations = [{ host: "fresh-rev5.example.org", port: 8443, protocol: "tcp" }];
  nodes.find((n) => n["data-testid"] === "egress-revoke-reload-destinations-btn").onClick();
  nodes = await ui.settle();
  const summaryReloaded = textOf(nodes.find((n) => n["data-testid"] === "egress-revoke-target-summary"));
  assert.match(summaryReloaded, /fresh-rev5\.example\.org:8443/);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-revoke-destinations-unavailable"), undefined);
});

// ===========================================================================
// 3. EgressSimulatorCard: AUI-3386, AUI-3191, AUI-4711, AUI-4432, AUI-3604
// ===========================================================================

test("AUI-3386, AUI-3191, AUI-4711, AUI-4432, AUI-3604: simulator preserves session UUID in URL, handles removed/invalid session, splits simultaneous errors, shrinks-0 Play icon & singular partial count", async () => {
  const prevWindow = globalThis.window;
  const mockWin = makeMockWindow(`/egress?sim_host=api.github.com&sim_port=8443&sim_proto=tcp&sim_session=${uuid}`);
  globalThis.window = mockWin;

  try {
    const simRequests = [];
    const api = {
      egressSimulate: async (req) => {
        simRequests.push(req);
        return {
          version: 1,
          evaluated_at: NOW_ISO,
          host: req.host,
          port: req.port,
          protocol: req.protocol,
          session_id: req.session_id,
          verdict: "allow",
          reason_code: "allowed_by_policy",
          matched_policy_id: "pol-1",
          matched_grant_id: null,
          ssrf_blocked: false,
          mutated: false,
          read_receipt: RECEIPT,
        };
      },
    };

    // 1) Available linked session: preserved & submitted with session_id (no PII in URL)
    const ui = mountComponent("components/egress/EgressSimulatorCard", "EgressSimulatorCard", {
      api,
      sessions: [{ id: uuid, label: "Session Confidentielle Alice" }],
      sessionsStatus: "partial",
      sessionsHasMore: true,
      onLoadMoreSessions() {},
      result: null,
      onResult() {},
    });
    let nodes = ui.render();

    // AUI-3604: scroll-mt-20 on simulator card
    assert.ok(String(nodes.find((n) => n["data-testid"] === "egress-live-simulator").className).includes("scroll-mt-20"));
    // AUI-4711: Play icon has shrink-0
    const playIcon = nodes.find((n) => n.tag === "Play");
    assert.ok(String(playIcon.className).includes("shrink-0"));
    // AUI-4432: 1 session -> singular FR & EN
    assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-sim-sessions-source-status")), /1 session chargée/);
    nodes = ui.setLocale("en");
    assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-sim-sessions-source-status")), /1 session loaded/);
    nodes = ui.setLocale("fr");

    // AUI-3386: linked session is selected and submitted (not silently reset to global!)
    assert.equal(nodes.find((n) => n["data-testid"] === "egress-sim-session-select").value, uuid);
    await nodes.find((n) => n["data-testid"] === "egress-sim-form").onSubmit({ preventDefault() {} });
    assert.equal(simRequests.length, 1);
    assert.equal(simRequests[0].session_id, uuid);
    assert.match(mockWin.location.search, new RegExp(`sim_session=${uuid}`));
    assert.ok(!mockWin.location.search.includes("Confidentielle"), "URL must never expose private session labels");

    // AUI-3191: Simultaneous host + port errors keep distinct aria-describedby targets & clear independently
    nodes.find((n) => n["data-testid"] === "egress-sim-host-input").onChange({ target: { value: "bad host !!" } });
    nodes.find((n) => n["data-testid"] === "egress-sim-port-input").onChange({ target: { value: "99999" } });
    nodes = ui.render();
    await nodes.find((n) => n["data-testid"] === "egress-sim-form").onSubmit({ preventDefault() {} });
    nodes = ui.render();
    assert.equal(nodes.find((n) => n["data-testid"] === "egress-sim-host-input")["aria-describedby"], "egress-sim-host-error");
    assert.equal(nodes.find((n) => n["data-testid"] === "egress-sim-port-input")["aria-describedby"], "egress-sim-port-error");
    assert.ok(nodes.find((n) => n["data-testid"] === "egress-sim-host-error"));
    assert.ok(nodes.find((n) => n["data-testid"] === "egress-sim-port-error"));
    // Fixing host clears host error while port error remains bound to port input
    nodes.find((n) => n["data-testid"] === "egress-sim-host-input").onChange({ target: { value: "api.github.com" } });
    nodes = ui.render();
    assert.equal(nodes.find((n) => n["data-testid"] === "egress-sim-host-error"), undefined);
    assert.ok(nodes.find((n) => n["data-testid"] === "egress-sim-port-error"));

    // 2) Removed linked session: warns & disables submit instead of simulating global ceiling
    const uiRemoved = mountComponent("components/egress/EgressSimulatorCard", "EgressSimulatorCard", {
      api,
      sessions: [{ id: secondUuid, label: "Other Session" }],
      sessionsStatus: "ready",
      result: null,
      onResult() {},
    });
    const removedNodes = uiRemoved.render();
    assert.ok(removedNodes.find((n) => n["data-testid"] === "egress-sim-session-stale"));
    assert.equal(removedNodes.find((n) => n["data-testid"] === "egress-sim-submit-btn").disabled, true);

    // 3) Invalid sim_session param: explicitly asks to reselect scope
    globalThis.window = makeMockWindow("/egress?sim_host=api.github.com&sim_session=not-a-valid-uuid");
    const uiInvalid = mountComponent("components/egress/EgressSimulatorCard", "EgressSimulatorCard", {
      api,
      sessions: [{ id: secondUuid, label: "Other Session" }],
      sessionsStatus: "ready",
      result: null,
      onResult() {},
    });
    const invalidNodes = uiInvalid.render();
    assert.ok(invalidNodes.find((n) => n["data-testid"] === "egress-sim-session-stale"));
    assert.equal(invalidNodes.find((n) => n["data-testid"] === "egress-sim-submit-btn").disabled, true);
  } finally {
    globalThis.window = prevWindow;
  }
});

// ===========================================================================
// 4. EgressView layout, RBAC empty state, French scope, touch targets,
//    tab scroll, status filter normalization, Back popstate, session pagination,
//    wizard draft isolation (AUI-3388, 3604, 3607, 4387, 4423, 4424, 4425, 4807, 4808, 4809)
// ===========================================================================

test("AUI-3388, AUI-3604, AUI-3607, AUI-4807, AUI-4808, AUI-4809: scrollable tabs, scroll-mt, Organisation prefix, 44px filters, read-only empty state & consistent plurals", async () => {
  // Unit check for AUI-4807 helper
  assert.equal(formatEgressScopeLabel("Tenant Astérive", "fr"), "Organisation Astérive");
  assert.equal(formatEgressScopeLabel("tenant:Astérive", "fr"), "Organisation Astérive");
  assert.equal(formatEgressScopeLabel("Tenant Astérive", "en"), "Organization Astérive");
  assert.equal(formatEgressScopeLabel("Session Alpha", "fr"), "Session Alpha");

  const apiWithOne = {
    egressPolicies: async () => ({
      version: 1,
      evaluated_at: NOW_ISO,
      items: [makePolicy({ session_label: "Tenant Astérive" })],
      read_receipt: RECEIPT,
    }),
    egressSummary: async () => makeSummary(),
    resources: async () => ({ items: [], next_cursor: null }),
  };

  const ui = mountComponent("views/EgressView", "EgressView", {
    api: apiWithOne,
    context: makeAdminContext(),
    capabilities: null,
    refreshSignal: 0,
  });
  let nodes = await ui.settle();

  // AUI-3388: horizontal scrollable tablist on mobile + shrink-0 triggers
  const tabsList = nodes.find((n) => n["data-testid"] === "egress-tabs-list");
  assert.ok(String(tabsList.className).includes("flex-nowrap"));
  assert.ok(String(tabsList.className).includes("overflow-x-auto"));
  const triggers = nodes.filter((n) => n.tag === "Tabs.Trigger");
  assert.ok(triggers.every((tr) => String(tr.className).includes("shrink-0")));

  // AUI-4106 / AUI-4708 / AUI-4712: harmonized tab labels (no "Approbations", no "en direct")
  assert.equal(textOf(nodes.find((n) => n["data-testid"] === "egress-tab-grants")).trim().replace(/\d+$/, "").trim(), "Autorisations temporaires");
  assert.equal(textOf(nodes.find((n) => n["data-testid"] === "egress-tab-revocations")).trim(), "Révocations");

  // AUI-3604: Tabs.Content has scroll-mt-20
  const contents = nodes.filter((n) => n.tag === "Tabs.Content");
  assert.ok(contents.length > 0 && contents.every((c) => String(c.className).includes("scroll-mt-20")));

  // AUI-4807: policy card heading uses "Organisation Astérive" (not "Tenant Astérive")
  const policyHeading = nodes.find((n) => n.tag === "h2" && textOf(n).includes("Astérive"));
  assert.equal(textOf(policyHeading).trim(), "Organisation Astérive");

  // AUI-3607: 1 destination placeholder matches singular counter (no generic plural)
  assert.match(nodes.find((n) => n["data-testid"] === "egress-dest-search").placeholder, /1 destination…/);

  // AUI-4808: protocol filter buttons & search input meet 44px minimum height
  assert.ok(String(nodes.find((n) => n["data-testid"] === "egress-dest-search").className).includes("min-h-[44px]"));
  for (const proto of ["all", "https", "http", "tcp"]) {
    assert.ok(String(nodes.find((n) => n["data-testid"] === `egress-proto-${proto}`).className).includes("min-h-[44px]"));
  }

  // AUI-4809: Read-only personal view with 0 policies explains why creation is absent and whom to contact
  const roUi = mountComponent("views/EgressView", "EgressView", {
    api: {
      egressPolicies: async () => ({ version: 1, evaluated_at: NOW_ISO, items: [], read_receipt: RECEIPT }),
      egressSummary: async () => makeSummary({ active_policies: 0 }),
      resources: async () => ({ items: [], next_cursor: null }),
    },
    context: makeReadOnlyContext(),
    capabilities: null,
    refreshSignal: 0,
  });
  const roNodes = await roUi.settle();
  const emptyPolicies = roNodes.find((n) => n.tag === "EmptyState");
  assert.ok(emptyPolicies);
  assert.match(String(emptyPolicies.description), /consultation seule.*administrateur/i);
  assert.equal(roNodes.find((n) => n["data-testid"] === "egress-empty-open-wizard"), undefined);
  assert.equal(roNodes.find((n) => n["data-testid"] === "egress-empty-starters"), undefined);
});

test("AUI-4387, AUI-4424, AUI-4423, AUI-4425: revocations status normalization, popstate same-tab status reload, session load-more recovery & clean new rule vs resume draft", async () => {
  const prevWindow = globalThis.window;
  const mockWin = makeMockWindow("/egress?tab=grants");
  globalThis.window = mockWin;

  try {
    const grantsQueries = [];
    let loadMoreResDeferred = null;
    let resourceCallCount = 0;

    const api = {
      egressPolicies: async () => ({ version: 1, evaluated_at: NOW_ISO, items: [], read_receipt: RECEIPT }),
      egressSummary: async () => makeSummary(),
      egressGrants: async (q) => {
        grantsQueries.push(q);
        const st = q.status ?? "all";
        return {
          version: 1,
          evaluated_at: NOW_ISO,
          items: [makeGrant({ grant_id: `g-${st}`, status: st === "all" ? "active" : st })],
          read_receipt: RECEIPT,
        };
      },
      resources: async (cursor, signal) => {
        resourceCallCount += 1;
        if (cursor === "cur-2") {
          loadMoreResDeferred = deferred();
          loadMoreResDeferred.signal = signal;
          return loadMoreResDeferred.promise;
        }
        return {
          items: [{ resource: { kind: "session", resource_id: uuid }, display_name: `Session #${resourceCallCount}` }],
          next_cursor: "cur-2",
        };
      },
    };

    const ui = mountComponent("views/EgressView", "EgressView", {
      api,
      context: makeAdminContext(),
      capabilities: null,
      refreshSignal: 0,
    });
    let nodes = await ui.settle();

    // AUI-4424: Filter grants to "pending" then "expired", then browser Back to "pending" -> must re-fetch status="pending"!
    const grantsPanel = nodes.find((n) => n.tag === "EgressGrantsPanel" && n.mode === "grants");
    grantsPanel.onStatusFilterChange("pending");
    nodes = await ui.settle();
    const pendingIdx = mockWin.historyIdx;
    assert.equal(grantsQueries.at(-1).status, "pending");

    nodes.find((n) => n.tag === "EgressGrantsPanel" && n.mode === "grants").onStatusFilterChange("expired");
    nodes = await ui.settle();
    assert.equal(grantsQueries.at(-1).status, "expired");
    const countBeforeBack = grantsQueries.length;

    mockWin.dispatchPopState(pendingIdx);
    nodes = await ui.settle();
    assert.equal(grantsQueries.length, countBeforeBack + 1, "AUI-4424: popstate on same tab with different status must trigger exactly 1 reload");
    assert.equal(grantsQueries.at(-1).status, "pending");
    assert.equal(nodes.find((n) => n.tag === "EgressGrantsPanel" && n.mode === "grants").grants[0].grant_id, "g-pending");

    // AUI-4387: Switch from grants (status="pending") -> revocations -> status MUST normalize to "all" (never query status="pending"!)
    nodes.find((n) => n.tag === "Tabs.Root").onValueChange("revocations");
    nodes = await ui.settle();
    assert.equal(grantsQueries.at(-1).status, undefined, "AUI-4387: revocations must not query excluded status=pending");
    assert.equal(nodes.find((n) => n.tag === "EgressGrantsPanel" && n.mode === "revocations").statusFilter, "all");

    // Shared status "active" IS preserved when switching grants -> revocations
    nodes.find((n) => n.tag === "Tabs.Root").onValueChange("grants");
    nodes = await ui.settle();
    nodes.find((n) => n.tag === "EgressGrantsPanel" && n.mode === "grants").onStatusFilterChange("active");
    nodes = await ui.settle();
    nodes.find((n) => n.tag === "Tabs.Root").onValueChange("revocations");
    nodes = await ui.settle();
    assert.equal(grantsQueries.at(-1).status, "active", "AUI-4387: shared status=active must be preserved");

    // AUI-4423: Start handleLoadMoreSessions(), interrupt with refreshSignal -> sessionsLoadingMore resets to false!
    nodes.find((n) => n.tag === "Tabs.Root").onValueChange("policies");
    nodes = await ui.settle();
    const simCard = nodes.find((n) => n.tag === "EgressSimulatorCard");
    const loadMoreP = simCard.onLoadMoreSessions();
    nodes = ui.render();
    assert.equal(nodes.find((n) => n.tag === "EgressSimulatorCard").sessionsLoadingMore, true);
    const abortedLoadMore = loadMoreResDeferred;
    ui.render({ refreshSignal: 1 });
    nodes = await ui.settle();
    assert.equal(abortedLoadMore.signal.aborted, true);
    abortedLoadMore.resolve({ items: [], next_cursor: null });
    await loadMoreP;
    nodes = ui.render();
    assert.equal(
      nodes.find((n) => n.tag === "EgressSimulatorCard").sessionsLoadingMore,
      false,
      "AUI-4423: refresh interruption must not leave sessionsLoadingMore permanently stuck true",
    );
    assert.equal(nodes.find((n) => n.tag === "EgressSimulatorCard").sessionsHasMore, true);

    // AUI-4425: Save draft in memory -> "Ajouter une règle" opens blank (null) while "Reprendre le brouillon" opens saved draft!
    nodes.find((n) => n.tag === "EgressPolicyWizardModal").onSaveDraftOnClose({
      selector: "tenant",
      destinations: [{ host: "saved-draft.example.org", port: 443, protocol: "https" }],
      ttlHours: 4,
    });
    nodes = ui.render();
    nodes.find((n) => n["data-testid"] === "egress-open-wizard").onClick();
    nodes = ui.render();
    assert.equal(
      nodes.find((n) => n.tag === "EgressPolicyWizardModal").initialDraft,
      null,
      "AUI-4425: Add rule must open a clean blank draft, never silently load savedWizardDraft",
    );
    nodes.find((n) => n.tag === "EgressPolicyWizardModal").onClose();
    nodes = ui.render();
    assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-saved-draft-banner"), "saved draft preserved after closing untouched blank wizard");
    nodes.find((n) => n["data-testid"] === "egress-wizard-resume-draft-btn").onClick();
    nodes = ui.render();
    assert.equal(
      nodes.find((n) => n.tag === "EgressPolicyWizardModal").initialDraft.destinations[0].host,
      "saved-draft.example.org",
      "AUI-4425: Resume draft opens saved draft explicitly",
    );
    ui.close();
  } finally {
    globalThis.window = prevWindow;
  }
});

// ===========================================================================
// 5. EgressGrantsPanel & EgressCoveragePanel: AUI-4105, 4106, 4665, 4666, 4708,
//    4709, 4710, 4712, 4758, 4766, 3606
// ===========================================================================

test("AUI-4105, AUI-4106, AUI-4665, AUI-4666, AUI-4708: KPI alignment & active-only label, distinct proof buttons & empty breakdown state", () => {
  let jumpedActive = 0;
  const stripUi = mountComponent("components/egress/EgressCoveragePanel", "EgressSummaryKpiStrip", {
    summary: makeSummary({ active_grants: 3, allowed_attempts: 0 }),
    onJumpTab() {},
    onJumpActiveGrants: () => {
      jumpedActive += 1;
    },
  });
  let nodes = stripUi.render();
  // AUI-4106 & AUI-4708: explicit active temporary grants title + clicking invokes active jump
  const activeGrantsCard = nodes.find((n) => n["data-testid"] === "egress-kpi-active-grants");
  assert.match(textOf(activeGrantsCard), /Autorisations temporaires actives/);
  assert.match(textOf(activeGrantsCard), /Actives uniquement/);
  activeGrantsCard.onClick();
  assert.equal(jumpedActive, 1);

  // AUI-4105: all 4 KPI label containers reserve uniform 2-line height (`min-h-[2.5rem]`)
  const headerContainers = nodes.filter((n) => n.tag === "div" && String(n.className ?? "").includes("min-h-[2.5rem]"));
  assert.equal(headerContainers.length, 4);

  // AUI-4665 & AUI-4666: Distinct TechDetailsButton labels/titles + zero-attempt empty notice instead of full gray bar
  const covUi = mountComponent("components/egress/EgressCoveragePanel", "EgressCoveragePanel", {
    coverage: makeCoverage(),
    summary: makeSummary({ allowed_attempts: 0, pending_reviews: 0, denied_attempts: 0, direct_drops: 0 }),
    canCoverage: true,
    canSummary: true,
  });
  nodes = covUi.render();
  const proofBtns = nodes.filter((n) => n.tag === "TechDetailsButton");
  assert.equal(proofBtns.length, 2);
  assert.notEqual(proofBtns[0].label, proofBtns[1].label, "AUI-4665: two proof buttons must have distinct accessible labels");
  assert.match(proofBtns[0].label, /tentatives/i);
  assert.match(proofBtns[1].label, /couverture/i);
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-breakdown-empty"), "AUI-4666: explicit zero-attempt notice");
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-breakdown-bar"), undefined, "AUI-4666: no misleading gray bar when total=0");

  // With attempts > 0, stacked bar renders and empty notice disappears
  nodes = covUi.render({ summary: makeSummary({ allowed_attempts: 5, pending_reviews: 0, denied_attempts: 0, direct_drops: 0 }) });
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-breakdown-bar"));
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-breakdown-empty"), undefined);
});

test("AUI-3606, AUI-4709, AUI-4710, AUI-4712, AUI-4758, AUI-4766: grants/revocations read-only help, refresh snapshot bar, balanced empty text & 3-state revocations empty title", () => {
  let refreshCount = 0;

  // Read-only grants empty state
  const grantsRoUi = mountComponent("components/egress/EgressGrantsPanel", "EgressGrantsPanel", {
    mode: "grants",
    grants: [],
    canApprove: false,
    canRevoke: false,
    loadedAt: NOW_ISO,
    onRefresh: () => {
      refreshCount += 1;
    },
    onOpenWizard() {},
    onRevokeGrant() {},
    onInspectGrant() {},
  });
  let nodes = grantsRoUi.render();
  // AUI-4710 & AUI-4758: read-only explanation + point-in-time refresh mention (no "dès leur création")
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-grants-readonly-notice"));
  const grantsEmpty = nodes.find((n) => n.tag === "EmptyState");
  assert.ok(String(grantsEmpty.className).includes("[&_p]:text-balance"), "AUI-4709: balanced empty state description");
  assert.ok(!String(grantsEmpty.description).includes("dès leur création"), "AUI-4758: must not promise spontaneous appearance");
  assert.match(String(grantsEmpty.description), /Actualiser/i);
  assert.match(String(grantsEmpty.description), /administrateur|opérateur/i);
  // AUI-4712: snapshot freshness bar + refresh action
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-grants-snapshot-bar"));
  nodes.find((n) => n["data-testid"] === "egress-grants-refresh-btn").onClick();
  assert.equal(refreshCount, 1);

  // Admin empty grants: single creation button (not duplicated inside empty state!)
  const grantsAdminUi = mountComponent("components/egress/EgressGrantsPanel", "EgressGrantsPanel", {
    mode: "grants",
    grants: [],
    canApprove: true,
    canRevoke: true,
    loadedAt: NOW_ISO,
    onRefresh() {},
    onOpenWizard() {},
    onRevokeGrant() {},
    onInspectGrant() {},
  });
  nodes = grantsAdminUi.render();
  const createBtns = nodes.filter((n) => n.tag === "Button" && textOf(n).includes("Nouvelle autorisation temporaire"));
  assert.equal(createBtns.length, 1, "AUI-3606: avoid duplicating the same creation CTA twice when grants list is empty");

  // Revocations general empty state: mentions all 3 statuses (active, revoking, revoked) + refresh bar
  const revUi = mountComponent("components/egress/EgressGrantsPanel", "EgressGrantsPanel", {
    mode: "revocations",
    grants: [],
    canApprove: false,
    canRevoke: true,
    statusFilter: "pending", // AUI-4387: incompatible status passed directly still normalizes to "all"
    loadedAt: NOW_ISO,
    onRefresh: () => {
      refreshCount += 1;
    },
    onOpenWizard() {},
    onRevokeGrant() {},
    onInspectGrant() {},
  });
  nodes = revUi.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-revocations-filter-all")["aria-pressed"], true);
  const revEmpty = nodes.find((n) => n.tag === "EmptyState");
  assert.match(String(revEmpty.title), /active, en révocation ou révoquée/i, "AUI-4766: must cover all 3 statuses");
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-revocations-snapshot-bar"));
  nodes.find((n) => n["data-testid"] === "egress-revocations-refresh-btn").onClick();
  assert.equal(refreshCount, 2);
});

// ===========================================================================
// 6. EgressPolicyWizardModal: AUI-3606, 4418, 4419, 4420, 4421, 4432,
//    4652, 4653, 4654, 4655, 4656, 4658
// ===========================================================================

test("AUI-3606, AUI-4418..4421, AUI-4432, AUI-4652..4658: wizard intent, presets duration/dedup, Port label, portrait summary, stepper, bulk partial preserve, clear-all undo, revoke_requested state & Step 3 wrap", async () => {
  // Verify shared presets catalog alignment (AUI-4652, AUI-4654, AUI-4658)
  const fallbackPresets = resolveEgressPresets(null);
  assert.equal(fallbackPresets.find((p) => p.id === "strict").ttl_hours, 1);
  assert.equal(fallbackPresets.find((p) => p.id === "local_only").ttl_hours, 24);
  const ent = fallbackPresets.find((p) => p.id === "enterprise_25");
  assert.equal(ent.label_fr, "Entreprise", "AUI-4654: Enterprise title must not repeat host count");
  assert.ok(!ent.description_fr.includes("25"), "AUI-4654: Enterprise description must not repeat host count");

  const inspectQueue = [];
  const api = {
    simulatePolicy: async (req) => ({
      version: 1,
      kind: "egress_policy_preview",
      dry_run: true,
      valid: true,
      evaluated_at: NOW_ISO,
      verdict: "allow",
      reason_code: "ok",
      summary_fr: "OK",
      summary_en: "OK",
      checks: [],
      conflicts: [],
      normalized_destinations: req.destinations,
      read_receipt: RECEIPT,
    }),
    inspectEgressPolicy: async () => inspectQueue.shift() ?? makeInspection({ head: { presence: "absent" } }),
    replaceEgressPolicy: async () => ({}),
    revokeEgressPolicy: async () => ({}),
  };

  const ui = mountComponent("components/EgressPolicyWizardModal", "EgressPolicyWizardModal", {
    open: true,
    onClose() {},
    api,
    capabilities: null,
    existingPolicies: [
      makePolicy({
        destinations: [
          { host: `${"kept-seg.".repeat(12)}example.org`, port: 443, protocol: "https" },
          { host: `${"removed-seg.".repeat(12)}example.org`, port: 443, protocol: "https" },
        ],
      }),
    ],
    availableSessions: [{ id: uuid, label: "Session Unique" }],
    sessionsStatus: "partial",
    sessionsHasMore: true,
    initialDraft: {
      selector: "session",
      sessionId: uuid,
      destinations: [],
      ttlHours: 4,
      intent: "temporary_grant",
      presetId: "strict",
    },
    onCommitted() {},
  });

  let nodes = await ui.settle();

  // AUI-3606: Temporary grant intent distinguishes title & banner
  assert.match(String(nodes.find((n) => n.dataTestId === "egress-wizard-modal").title), /Nouvelle autorisation temporaire/);
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-intent-banner")), /autorisation temporaire/);

  // AUI-4658: presetId="strict" preserved as active on open
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-preset-strict")["aria-pressed"], true);
  // AUI-4652: Strict shows 1 heure while Local uniquement shows 24 heures + disambiguation note
  assert.equal(textOf(nodes.find((n) => n["data-testid"] === "egress-preset-strict-ttl")).trim(), "1 heure");
  assert.equal(textOf(nodes.find((n) => n["data-testid"] === "egress-preset-local_only-ttl")).trim(), "24 heures");
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-zero-host-presets-note"));

  // AUI-4653: Visible Port label linked via htmlFor to egress-wizard-port-input
  const portLabel = nodes.find((n) => n["data-testid"] === "egress-wizard-port-label");
  assert.equal(portLabel.htmlFor, "egress-wizard-port-input");
  assert.equal(textOf(portLabel).trim(), "Port");
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-port-input").id, "egress-wizard-port-input");

  // AUI-4655: Footer summary shows scope, duration & destination count before Simulate button
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-footer-summary")), /4 heures.*0 destination/);

  // AUI-4656: Stepper separates number badge from label in all 3 items
  for (const num of [1, 2, 3]) {
    const stepLi = nodes.find((n) => n["data-testid"] === `egress-wizard-stepper-${num}`);
    assert.ok(String(stepLi.className).includes("flex"), `step ${num} uses flex layout separating number & label`);
  }

  // AUI-4432: 1 partial session uses singular FR & EN
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-sessions-source-status")), /1 session chargée/);

  // AUI-4420: Partial bulk import keeps all 4 rejected lines editable + lists all 4 issues
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-toggle").onClick();
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-input").onChange({
    target: {
      value: [
        "good.example.org:443",
        "bad1.example.org:70000",
        "bad2.example.org:0",
        "127.0.0.1:443",
        "localhost:443",
      ].join("\n"),
    },
  });
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-apply").onClick();
  nodes = ui.render();
  const issuesBox = nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-issues");
  assert.ok(issuesBox, "AUI-4420: full issues list shown after partial import");
  const issuesText = textOf(issuesBox);
  for (const bad of ["bad1.example.org:70000", "bad2.example.org:0", "127.0.0.1", "localhost"]) {
    assert.ok(issuesText.includes(bad), `AUI-4420: missing rejected item ${bad}`);
  }
  // Reopen via fix button -> textarea still contains all 4 failed lines!
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-reopen-fix").onClick();
  nodes = ui.render();
  const preservedBulkVal = nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-input").value;
  assert.ok(preservedBulkVal.includes("bad1.example.org:70000") && preservedBulkVal.includes("localhost"));

  // AUI-4421: Add 2 more hosts, filter, Clear all -> undo restores ALL hosts (including filtered-out) & filter!
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-input").onChange({
    target: { value: "second.example.org\nthird.example.org\nfourth.example.org\nfifth.example.org\nsixth.example.org\nseventh.example.org" },
  });
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-apply").onClick();
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-dest-filter").onChange({ target: { value: "second" } });
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-clear-all").onClick();
  nodes = ui.render();
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-draft-capacity")), /\(0 \/ 128/);
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-preset-undo-banner")), /7 destinations retirées/);
  nodes.find((n) => n["data-testid"] === "egress-wizard-preset-undo-btn").onClick();
  nodes = ui.render();
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-draft-capacity")), /\(7 \/ 128/);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-dest-filter").value, "second");

  // AUI-4419: Step 3 added/kept/removed long hosts (>120 chars) allow wrapping (`max-w-full whitespace-normal break-all`)
  const longAdded = `${"added-seg.".repeat(12)}example.org`;
  const longKept = `${"kept-seg.".repeat(12)}example.org`;
  nodes.find((n) => n["data-testid"] === "egress-wizard-scope-select").onChange({ target: { value: "tenant" } });
  nodes.find((n) => n["data-testid"] === "egress-wizard-clear-all").onClick();
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-toggle").onClick();
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-input").onChange({
    target: { value: `${longAdded}\n${longKept}` },
  });
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-apply").onClick();
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-simulate-btn").onClick();
  nodes = await ui.settle();
  inspectQueue.push(makeInspection({ head: { presence: "present", revision: 3, epoch: 2, state: "active" } }));
  nodes.find((n) => n["data-testid"] === "egress-wizard-next-btn").onClick();
  nodes = await ui.settle();
  for (const tid of [
    "egress-wizard-step3-added-pill",
    "egress-wizard-step3-kept-pill",
    "egress-wizard-step3-removed-pill",
  ]) {
    const pill = nodes.find((n) => n["data-testid"] === tid);
    assert.ok(pill, `expected ${tid}`);
    assert.ok(String(pill.className).includes("max-w-full"));
    assert.ok(String(pill.className).includes("whitespace-normal"));
    assert.ok(String(pill.className).includes("break-all"));
  }

  // AUI-4418: Empty draft when server head is `revoke_requested` -> distinct "Révocation déjà en cours" state (NOT default-deny already active!)
  nodes.find((n) => n["data-testid"] === "egress-wizard-back-btn").onClick();
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-back-btn").onClick();
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-clear-all").onClick();
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-simulate-btn").onClick();
  nodes = await ui.settle();
  inspectQueue.push(
    makeInspection({ head: { presence: "present", revision: 3, epoch: 2, state: "revoke_requested" } }),
    makeInspection({ head: { presence: "present", revision: 3, epoch: 2, state: "revoke_requested" } }),
  );
  nodes.find((n) => n["data-testid"] === "egress-wizard-next-btn").onClick();
  nodes = await ui.settle();
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-operation-kind")), /Révocation déjà en cours/);
  const effectText = textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-step3-empty-effect"));
  assert.match(effectText, /déjà en cours d’application/);
  assert.ok(!effectText.includes("est déjà actif"));
  nodes.find((n) => n["data-testid"] === "egress-wizard-confirm-btn").onClick();
  nodes = await ui.settle();
  assert.ok(ui.toasts.some((t) => t.kind === "info" && t.msg.includes("déjà en cours d’application")));
});

// ===========================================================================
// 7. EgressAttemptsPanel: AUI-4426, AUI-4427, AUI-4664, AUI-4756, AUI-4757
// ===========================================================================

test("AUI-4426, AUI-4427, AUI-4664, AUI-4756, AUI-4757: no duplicate Load More on empty filter, singular loaded count, neutral journal empty icon, labeled search & 44px filter toolbar", () => {
  // 1) AUI-4664: ordinary empty journal uses FileText (not AlertTriangle!)
  const emptyJournalUi = mountComponent("components/egress/EgressAttemptsPanel", "EgressAttemptsPanel", {
    mode: "journal",
    attempts: [],
    hasMore: false,
    loadingMore: false,
    canApprove: true,
    dismissedPendingIds: new Set(),
    onLoadMore() {},
    onApproveAttempt() {},
    onKeepDenied() {},
    onInspectAttempt() {},
  });
  let nodes = emptyJournalUi.render();
  assert.ok(nodes.some((n) => n.tag === "FileText"), "AUI-4664: ordinary empty journal uses FileText icon");
  assert.equal(nodes.some((n) => n.tag === "AlertTriangle"), false, "AUI-4664: no warning triangle on ordinary empty journal");

  // 2) AUI-4756 & AUI-4757: persistent visible label + unified 44px controls
  const searchInput = nodes.find((n) => n["data-testid"] === "egress-journal-search");
  const searchLabel = nodes.find((n) => n.tag === "label" && n.htmlFor === searchInput.id);
  assert.ok(searchLabel, "AUI-4756: persistent visible label associated via htmlFor");
  assert.match(textOf(searchLabel), /tentatives chargées/i);
  assert.ok(String(searchInput.className).includes("min-h-[44px]"), "AUI-4757: search input >= 44px");
  assert.ok(
    String(nodes.find((n) => n["data-testid"] === "egress-journal-outcome-all").className).includes("min-h-[44px]"),
    "AUI-4757: outcome button >= 44px",
  );
  assert.ok(
    String(nodes.find((n) => n["data-testid"] === "egress-journal-conn-filter").className).includes("min-h-[44px]"),
    "AUI-4757: connection select >= 44px",
  );

  // 3) AUI-4427: 1 loaded item -> singular FR & EN; 2 items -> plural
  const oneUi = mountComponent("components/egress/EgressAttemptsPanel", "EgressAttemptsPanel", {
    mode: "journal",
    attempts: [makeAttempt({ attempt_id: "att-1" })],
    hasMore: true,
    loadingMore: false,
    canApprove: true,
    dismissedPendingIds: new Set(),
    onLoadMore() {},
    onApproveAttempt() {},
    onKeepDenied() {},
    onInspectAttempt() {},
  });
  nodes = oneUi.render();
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-journal-scope-count")), /1 sur 1 tentative chargée/);
  nodes = oneUi.setLocale("en");
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-journal-scope-count")), /1 of 1 loaded attempt/);
  nodes = oneUi.setLocale("fr");

  // AUI-4426: When filter produces 0 results with hasMore=true, ONLY 1 Load More button exists (no duplicate bottom button!)
  nodes.find((n) => n["data-testid"] === "egress-journal-search").onChange({ target: { value: "no-match-zzz" } });
  nodes = oneUi.render();
  const loadMoreButtons = nodes.filter(
    (n) =>
      n["data-testid"] === "egress-journal-empty-load-more-btn" ||
      n["data-testid"] === "egress-journal-load-more-btn",
  );
  assert.equal(loadMoreButtons.length, 1, "AUI-4426: filtered empty state must show only ONE load-more button");

  // Same for pending mode with 0 matching items + hasMore=true
  const pendingUi = mountComponent("components/egress/EgressAttemptsPanel", "EgressAttemptsPanel", {
    mode: "pending",
    attempts: [makeAttempt({ attempt_id: "att-allow", outcome: "allow" })],
    hasMore: true,
    loadingMore: false,
    canApprove: true,
    dismissedPendingIds: new Set(),
    onLoadMore() {},
    onApproveAttempt() {},
    onKeepDenied() {},
    onInspectAttempt() {},
  });
  const pendingNodes = pendingUi.render();
  const pendingLoadMore = pendingNodes.filter(
    (n) =>
      n["data-testid"] === "egress-pending-partial-load-more-btn" ||
      n["data-testid"] === "egress-pending-load-more-btn",
  );
  assert.equal(pendingLoadMore.length, 1, "AUI-4426: pending partial empty state must show only ONE load-more button");
});
