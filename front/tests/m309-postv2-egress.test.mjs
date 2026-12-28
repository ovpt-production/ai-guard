// M309 Post-V2 Egress & Dialog Fixes:
// Nominative component tests covering all 8 assigned findings (FR & EN):
// P1: AUI-5182
// P2: AUI-5155, AUI-5156, AUI-5158, AUI-5159, AUI-5160, AUI-5183
// P3: AUI-5184
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { catalogue, context, secondUuid, tenantScope, uuid } from "./human-fixtures.mjs";

const _open = [];
afterEach(() => {
  while (_open.length) _open.pop().close();
});

const NOW_ISO = "2026-12-28T01:30:00Z";
const EARLIER_ISO = "2026-12-28T00:30:00Z";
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

function mountComponent(relPath, exportName, initialProps, initialLocale = "fr", options = {}) {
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
    if (options.resolveReal && options.resolveReal(spec)) {
      return options.resolveReal(spec);
    }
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
    if (options.onTreeNodes) options.onTreeNodes(nodes);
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

function makeMockDialogElement() {
  const listeners = new Map();
  const el = {
    open: false,
    returnValue: "",
    showModalCalls: 0,
    closeCalls: 0,
    showModal() {
      el.showModalCalls += 1;
      el.open = true;
    },
    close() {
      el.closeCalls += 1;
      if (!el.open) return;
      el.open = false;
      el.dispatch("close", {});
    },
    setAttribute(name) {
      if (name === "open") el.open = true;
    },
    querySelector() {
      return null;
    },
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      let prevented = false;
      const ev = {
        ...event,
        preventDefault() {
          prevented = true;
        },
        get defaultPrevented() {
          return prevented;
        },
      };
      for (const fn of listeners.get(type) ?? []) fn(ev);
      return ev;
    },
  };
  return el;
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

// ===========================================================================
// 1. P1 OBLIGATOIRE — AUI-5182:
//    Discarding new draft B never deletes retained draft A; native close on
//    dirty B guards against silent overwrite of A; resuming A keeps normal
//    discard & update semantics.
// ===========================================================================

test("AUI-5182 [P1]: NativeDialog guardClose blocks silent native dismissal and EgressView/Wizard distinguish new draft B from retained draft A (FR & EN)", async () => {
  // Part A: NativeDialog guardClose behavior (Escape, X, backdrop, forced close)
  const mockDialogEl = makeMockDialogElement();
  let dialogCloseNotified = 0;
  const dialogUi = mountComponent(
    "ui/Dialog",
    "NativeDialog",
    {
      open: true,
      onClose: () => {
        dialogCloseNotified += 1;
      },
      title: "Rule wizard",
      guardClose: true,
      children: "body",
    },
    "fr",
    {
      onTreeNodes(nodes) {
        const dialogNode = nodes.find((n) => n.tag === "dialog");
        if (dialogNode?.ref && !dialogNode.ref.current) {
          dialogNode.ref.current = mockDialogEl;
        }
      },
    },
  );
  let dNodes = dialogUi.render();
  const dialogNode = dNodes.find((n) => n.tag === "dialog");
  assert.equal(
    dialogNode.closedby,
    "closerequest",
    "guardClose=true (when not busy) must set closedby='closerequest' so Escape still fires cancel in Chromium while native backdrop close is disabled",
  );
  assert.equal(mockDialogEl.open, true);

  // Escape (`cancel`) calls preventDefault() and delegates to onClose() without closing
  const escEv = mockDialogEl.dispatch("cancel");
  assert.equal(escEv.defaultPrevented, true, "Escape must be prevented when guardClose=true");
  assert.equal(dialogCloseNotified, 1);
  assert.equal(mockDialogEl.open, true);

  // X button calls onClose() without calling el.close()
  const closeBtn = dNodes.find((n) => n.tag === "button" && n["aria-label"] === I18N_MESSAGES.fr.close);
  assert.ok(closeBtn);
  const closeCallsBeforeX = mockDialogEl.closeCalls;
  closeBtn.onClick();
  assert.equal(mockDialogEl.closeCalls, closeCallsBeforeX, "X button must not call el.close() when guardClose=true");
  assert.equal(dialogCloseNotified, 2);

  // Backdrop click calls onClose() without calling el.close()
  mockDialogEl.dispatch("pointerdown", { target: mockDialogEl });
  mockDialogEl.dispatch("pointerup", { target: mockDialogEl });
  assert.equal(mockDialogEl.closeCalls, closeCallsBeforeX, "backdrop must not call el.close() when guardClose=true");
  assert.equal(dialogCloseNotified, 3);

  // Forced native close re-opens modal via showModal() and invokes onClose()
  const showModalBeforeForced = mockDialogEl.showModalCalls;
  mockDialogEl.open = false;
  mockDialogEl.dispatch("close");
  assert.equal(mockDialogEl.showModalCalls, showModalBeforeForced + 1, "forced close must re-open via showModal()");
  assert.equal(mockDialogEl.open, true);
  assert.equal(dialogCloseNotified, 4);

  // Turning guardClose=false restores normal closedby='any' and native el.close()
  dNodes = dialogUi.render({ guardClose: false });
  assert.equal(dNodes.find((n) => n.tag === "dialog").closedby, "any");
  const escUnguarded = mockDialogEl.dispatch("cancel");
  assert.equal(escUnguarded.defaultPrevented, false);

  // Part B: EgressView tracks wizardDraftOrigin ("fresh" vs "resumed" vs "external")
  const viewApi = {
    egressPolicies: async () => ({ version: 1, evaluated_at: NOW_ISO, items: [], read_receipt: RECEIPT }),
    egressSummary: async () => makeSummary(),
    resources: async () => ({ items: [], next_cursor: null }),
  };
  const viewUi = mountComponent("views/EgressView", "EgressView", {
    api: viewApi,
    context: makeAdminContext(),
    capabilities: null,
    refreshSignal: 0,
  });
  let vNodes = await viewUi.settle();
  const draftA = {
    selector: "tenant",
    destinations: [{ host: "retained-a.example.org", port: 443, protocol: "https" }],
    ttlHours: 4,
  };
  vNodes.find((n) => n.tag === "EgressPolicyWizardModal").onSaveDraftOnClose(draftA);
  vNodes = viewUi.render();
  assert.ok(vNodes.find((n) => n["data-testid"] === "egress-wizard-saved-draft-banner"));

  // Open new blank rule B -> editingSavedDraft MUST be false while hasSavedDraft is true
  vNodes.find((n) => n["data-testid"] === "egress-open-wizard").onClick();
  vNodes = viewUi.render();
  const wizardOnNew = vNodes.find((n) => n.tag === "EgressPolicyWizardModal");
  assert.equal(wizardOnNew.open, true);
  assert.equal(wizardOnNew.initialDraft, null);
  assert.equal(wizardOnNew.hasSavedDraft, true);
  assert.equal(wizardOnNew.editingSavedDraft, false, "AUI-5182: Add rule opens draft B with editingSavedDraft=false");

  // Close B without calling onDiscardDraft -> banner for A remains!
  wizardOnNew.onClose();
  vNodes = viewUi.render();
  assert.ok(vNodes.find((n) => n["data-testid"] === "egress-wizard-saved-draft-banner"));

  // Resume A -> editingSavedDraft MUST be true
  vNodes.find((n) => n["data-testid"] === "egress-wizard-resume-draft-btn").onClick();
  vNodes = viewUi.render();
  const wizardOnResume = vNodes.find((n) => n.tag === "EgressPolicyWizardModal");
  assert.equal(wizardOnResume.hasSavedDraft, true);
  assert.equal(wizardOnResume.editingSavedDraft, true, "AUI-5182: Resume draft sets editingSavedDraft=true");
  assert.equal(wizardOnResume.initialDraft.destinations[0].host, "retained-a.example.org");

  // Part C: EgressPolicyWizardModal editing blank B while A is retained (FR & EN)
  let savedCalls = [];
  let discardCalls = 0;
  let closedCalls = 0;
  const wizardB = mountComponent("components/EgressPolicyWizardModal", "EgressPolicyWizardModal", {
    open: true,
    onClose: () => {
      closedCalls += 1;
    },
    onSaveDraftOnClose: (d) => savedCalls.push(d),
    onDiscardDraft: () => {
      discardCalls += 1;
    },
    hasSavedDraft: true,
    editingSavedDraft: false,
    api: {},
    capabilities: null,
    existingPolicies: [],
    availableSessions: [],
    initialDraft: null,
    onCommitted() {},
  });
  let wNodes = await wizardB.settle();
  assert.equal(wNodes.find((n) => n.dataTestId === "egress-wizard-modal").guardClose, false, "untouched B does not guard close");

  // Modify only TTL (24 -> 4) on B -> dirty!
  wNodes.find((n) => n["data-testid"] === "egress-wizard-ttl-select").onChange({ target: { value: "4" } });
  wNodes = wizardB.render();
  assert.equal(wNodes.find((n) => n.dataTestId === "egress-wizard-modal").guardClose, true, "dirty B with retained A must enable guardClose");

  // Trigger native close (Escape / X / backdrop) -> MUST open choice panel, NEVER overwrite A nor close!
  wNodes.find((n) => n.dataTestId === "egress-wizard-modal").onClose();
  wNodes = wizardB.render();
  assert.equal(savedCalls.length, 0, "native close on dirty B must NOT silently overwrite A");
  assert.equal(closedCalls, 0, "native close on dirty B must NOT close dialog before explicit choice");
  const distinctNoticeFr = wNodes.find((n) => n["data-testid"] === "egress-wizard-discard-distinct-notice");
  assert.ok(distinctNoticeFr, "distinct retained draft notice must be visible");
  assert.match(textOf(distinctNoticeFr), /remplacera le brouillon précédent.*laissera le brouillon précédent intact/i);

  // Verify EN copy too
  wNodes = wizardB.setLocale("en");
  const distinctNoticeEn = wNodes.find((n) => n["data-testid"] === "egress-wizard-discard-distinct-notice");
  assert.match(textOf(distinctNoticeEn), /replace the previously retained draft.*leave the previously retained draft intact/i);
  assert.match(textOf(wNodes.find((n) => n["data-testid"] === "egress-wizard-discard-confirm-btn")), /keep previous/i);
  wNodes = wizardB.setLocale("fr");

  // Continue editing -> panel closes, stays open
  wNodes.find((n) => n["data-testid"] === "egress-wizard-discard-cancel").onClick();
  wNodes = wizardB.render();
  assert.equal(wNodes.find((n) => n["data-testid"] === "egress-wizard-discard-confirm"), undefined);

  // Cancel -> Discard B -> MUST NOT call onDiscardDraft (A stays intact!)
  wNodes.find((n) => n["data-testid"] === "egress-wizard-cancel-btn").onClick();
  wNodes = wizardB.render();
  wNodes.find((n) => n["data-testid"] === "egress-wizard-discard-confirm-btn").onClick();
  assert.equal(discardCalls, 0, "AUI-5182: discarding B MUST NOT delete retained draft A");
  assert.equal(savedCalls.length, 0);
  assert.equal(closedCalls, 1);

  // Explicit "Close & replace retained draft" DOES replace A with B
  wizardB.render({ open: false });
  wNodes = await wizardB.settle();
  wizardB.render({ open: true });
  wNodes = await wizardB.settle();
  wNodes.find((n) => n["data-testid"] === "egress-wizard-ttl-select").onChange({ target: { value: "168" } });
  wNodes = wizardB.render();
  wNodes.find((n) => n["data-testid"] === "egress-wizard-cancel-btn").onClick();
  wNodes = wizardB.render();
  wNodes.find((n) => n["data-testid"] === "egress-wizard-save-draft-close").onClick();
  assert.equal(savedCalls.length, 1);
  assert.equal(savedCalls[0].ttlHours, 168);

  // Part D: Resuming A (`editingSavedDraft: true`) keeps normal update-on-native-close & delete-A-on-discard
  savedCalls = [];
  discardCalls = 0;
  closedCalls = 0;
  const wizardA = mountComponent("components/EgressPolicyWizardModal", "EgressPolicyWizardModal", {
    open: true,
    onClose: () => {
      closedCalls += 1;
    },
    onSaveDraftOnClose: (d) => savedCalls.push(d),
    onDiscardDraft: () => {
      discardCalls += 1;
    },
    hasSavedDraft: true,
    editingSavedDraft: true,
    api: {},
    capabilities: null,
    existingPolicies: [],
    availableSessions: [],
    initialDraft: draftA,
    onCommitted() {},
  });
  let aNodes = await wizardA.settle();
  aNodes.find((n) => n["data-testid"] === "egress-wizard-ttl-select").onChange({ target: { value: "24" } });
  aNodes = wizardA.render();
  assert.equal(aNodes.find((n) => n.dataTestId === "egress-wizard-modal").guardClose, false, "resumed A does not block native close");

  // Native close on dirty A updates A and closes without blocking
  aNodes.find((n) => n.dataTestId === "egress-wizard-modal").onClose();
  assert.equal(savedCalls.length, 1);
  assert.equal(savedCalls[0].ttlHours, 24);
  assert.equal(closedCalls, 1);

  // Cancel -> Discard on resumed A DOES delete A (`onDiscardDraft` called)
  aNodes.find((n) => n["data-testid"] === "egress-wizard-cancel-btn").onClick();
  aNodes = wizardA.render();
  aNodes.find((n) => n["data-testid"] === "egress-wizard-discard-confirm-btn").onClick();
  assert.equal(discardCalls, 1, "resumed A discard must delete retained draft A");
  assert.equal(closedCalls, 2);
});

// ===========================================================================
// 2. P2 — AUI-5155:
//    Empty breakdown must NOT show "0 sur 4 096 événements" / "0 of 4,096 events"
//    while preserving the empty message and the upper-bound note below.
// ===========================================================================

test("AUI-5155 [P2]: EgressCoveragePanel omits fixed 4,096 denominator on empty breakdown while keeping ceiling note (FR & EN, 0 and >=1 attempts)", () => {
  const emptySummary = makeSummary({
    allowed_attempts: 0,
    pending_reviews: 0,
    denied_attempts: 0,
    direct_drops: 0,
  });
  const ui = mountComponent("components/egress/EgressCoveragePanel", "EgressCoveragePanel", {
    coverage: makeCoverage(),
    summary: emptySummary,
    canCoverage: true,
    canSummary: true,
  });

  // 0 attempts — FR
  let nodes = ui.render();
  const emptyFr = textOf(nodes.find((n) => n["data-testid"] === "egress-breakdown-empty"));
  const noteFr = textOf(nodes.find((n) => n["data-testid"] === "egress-breakdown-scope-note"));
  assert.match(emptyFr, /Aucune tentative réseau observée/);
  assert.ok(!emptyFr.includes("4 096"), "FR empty breakdown must not show fixed 4 096 denominator");
  assert.ok(!/sur 4[\s\u00a0]096/.test(emptyFr));
  assert.match(noteFr, /au plus les 4 096 événements/);

  // 0 attempts — EN
  nodes = ui.setLocale("en");
  const emptyEn = textOf(nodes.find((n) => n["data-testid"] === "egress-breakdown-empty"));
  const noteEn = textOf(nodes.find((n) => n["data-testid"] === "egress-breakdown-scope-note"));
  assert.match(emptyEn, /No network attempts observed/);
  assert.ok(!emptyEn.includes("4,096"), "EN empty breakdown must not show fixed 4,096 denominator");
  assert.ok(!/of 4,096/.test(emptyEn));
  assert.match(noteEn, /at most the 4,096/);

  // >= 1 attempt — EN then FR
  nodes = ui.render({ summary: makeSummary({ allowed_attempts: 1, pending_reviews: 0, denied_attempts: 0, direct_drops: 0 }) });
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-breakdown-empty"), undefined);
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-breakdown-bar"));
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-breakdown-scope-note")), /at most the 4,096/);

  nodes = ui.setLocale("fr");
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-breakdown-bar"));
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-breakdown-scope-note")), /au plus les 4 096/);
});

// ===========================================================================
// 3. P2 — AUI-5156:
//    Invalid sim_session link uses distinct sentinel option AND offers explicit
//    one-click recovery to Organization scope even when sessions list is empty.
// ===========================================================================

test("AUI-5156 [P2]: EgressSimulatorCard uses sentinel option and explicit org-scope recovery button for invalid sim_session when no sessions exist (FR & EN)", async () => {
  const prevWindow = globalThis.window;
  globalThis.window = makeMockWindow("/egress?sim_host=api.github.com&sim_session=bad-session-ref");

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

    // Path 1: Recover via <select> onChange to "" (Organization) with ZERO sessions available
    const ui1 = mountComponent("components/egress/EgressSimulatorCard", "EgressSimulatorCard", {
      api,
      sessions: [],
      sessionsStatus: "ready",
      result: null,
      onResult() {},
    });
    let nodes = ui1.render();
    const select = nodes.find((n) => n["data-testid"] === "egress-sim-session-select");
    assert.equal(select.value, "__invalid_linked_session__", "initial invalid value must differ from Organization ''");
    const sentinelOpt = nodes.find((n) => n.tag === "option" && n.value === "__invalid_linked_session__");
    assert.ok(sentinelOpt && sentinelOpt.disabled === true);
    assert.match(textOf(sentinelOpt), /Référence de session invalide/);
    const orgOpt = nodes.find((n) => n.tag === "option" && n.value === "");
    assert.ok(orgOpt && !orgOpt.disabled);
    assert.equal(nodes.find((n) => n["data-testid"] === "egress-sim-submit-btn").disabled, true);
    assert.ok(nodes.find((n) => n["data-testid"] === "egress-sim-session-stale"));

    // Verify EN sentinel & recovery button labels
    nodes = ui1.setLocale("en");
    assert.match(textOf(nodes.find((n) => n.tag === "option" && n.value === "__invalid_linked_session__")), /Invalid session reference/);
    assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-sim-select-org-scope-btn")), /Select organization scope/);
    nodes = ui1.setLocale("fr");
    assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-sim-select-org-scope-btn")), /Choisir la portée organisation/);

    // Choosing "" in <select> now fires a real change, clears error without auto-submitting
    nodes.find((n) => n["data-testid"] === "egress-sim-session-select").onChange({ target: { value: "" } });
    nodes = ui1.render();
    assert.equal(nodes.find((n) => n["data-testid"] === "egress-sim-session-select").value, "");
    assert.equal(nodes.find((n) => n["data-testid"] === "egress-sim-session-stale"), undefined);
    assert.equal(nodes.find((n) => n["data-testid"] === "egress-sim-submit-btn").disabled, false);
    assert.equal(simRequests.length, 0, "selecting Organization must not auto-submit");

    // Explicit submit now succeeds on Organization scope (session_id: null)
    await nodes.find((n) => n["data-testid"] === "egress-sim-form").onSubmit({ preventDefault() {} });
    assert.equal(simRequests.length, 1);
    assert.equal(simRequests[0].session_id, null);

    // Path 2: Recover via 1-click explicit recovery button inside egress-sim-session-stale
    globalThis.window = makeMockWindow("/egress?sim_host=api.github.com&sim_session=bad-session-ref");
    const ui2 = mountComponent("components/egress/EgressSimulatorCard", "EgressSimulatorCard", {
      api,
      sessions: [],
      sessionsStatus: "ready",
      result: null,
      onResult() {},
    });
    nodes = ui2.render();
    assert.equal(nodes.find((n) => n["data-testid"] === "egress-sim-submit-btn").disabled, true);
    nodes.find((n) => n["data-testid"] === "egress-sim-select-org-scope-btn").onClick();
    nodes = ui2.render();
    assert.equal(nodes.find((n) => n["data-testid"] === "egress-sim-session-select").value, "");
    assert.equal(nodes.find((n) => n["data-testid"] === "egress-sim-session-stale"), undefined);
    assert.equal(nodes.find((n) => n["data-testid"] === "egress-sim-submit-btn").disabled, false);
    assert.equal(simRequests.length, 1, "1-click org recovery must not auto-submit");
  } finally {
    globalThis.window = prevWindow;
  }
});

// ===========================================================================
// 4. P2 — AUI-5158:
//    Simulator proposal survives parent clearing autoOpenDraft & re-renders;
//    autoOpenNew opens blank wizard once; local edits survive parent re-renders.
// ===========================================================================

test("AUI-5158 [P2]: EgressView & EgressPolicyWizardModal preserve simulator proposal and local edits across parent re-renders and support autoOpenNew", async () => {
  const proposal = {
    selector: "tenant",
    destinations: [
      { host: "api.github.com", port: 443, protocol: "https" },
      { host: "crates.io", port: 443, protocol: "https" },
    ],
    ttlHours: 24,
  };
  const api = {
    egressPolicies: async () => ({ version: 1, evaluated_at: NOW_ISO, items: [], read_receipt: RECEIPT }),
    egressSummary: async () => makeSummary(),
    resources: async () => ({ items: [], next_cursor: null }),
  };

  let clearedCount = 0;
  const viewUi = mountComponent("views/EgressView", "EgressView", {
    api,
    context: makeAdminContext(),
    capabilities: null,
    refreshSignal: 0,
    autoOpenDraft: proposal,
    autoOpenNew: true,
    onClearAutoOpenDraft: () => {
      clearedCount += 1;
    },
  });
  let vNodes = await viewUi.settle();
  assert.equal(clearedCount, 1);
  let wiz = vNodes.find((n) => n.tag === "EgressPolicyWizardModal");
  assert.equal(wiz.open, true);
  assert.equal(wiz.initialDraft.destinations.length, 2);

  // Parent clears autoOpenDraft to null while keeping autoOpenNew=true (coordinated App.tsx contract)
  vNodes = viewUi.render({ autoOpenDraft: null, autoOpenNew: true });
  vNodes = await viewUi.settle();
  wiz = vNodes.find((n) => n.tag === "EgressPolicyWizardModal");
  assert.equal(wiz.open, true);
  assert.equal(wiz.initialDraft.destinations.length, 2, "proposal must survive clearing autoOpenDraft");

  // Defense-in-depth: even if an isolated parent re-passes an empty fallback draft while open, do NOT overwrite!
  vNodes = viewUi.render({ autoOpenDraft: { selector: "tenant", destinations: [], ttlHours: 24 }, autoOpenNew: true });
  vNodes = await viewUi.settle();
  wiz = vNodes.find((n) => n.tag === "EgressPolicyWizardModal");
  assert.equal(wiz.initialDraft.destinations.length, 2, "empty fallback must never wipe open proposal");

  // Direct autoOpenNew=true without autoOpenDraft opens blank wizard once and does not loop-reopen on close
  const newUi = mountComponent("views/EgressView", "EgressView", {
    api,
    context: makeAdminContext(),
    capabilities: null,
    refreshSignal: 0,
    autoOpenDraft: null,
    autoOpenNew: true,
  });
  let nNodes = await newUi.settle();
  assert.equal(nNodes.find((n) => n.tag === "EgressPolicyWizardModal").open, true);
  assert.equal(nNodes.find((n) => n.tag === "EgressPolicyWizardModal").initialDraft, null);
  nNodes.find((n) => n.tag === "EgressPolicyWizardModal").onClose();
  nNodes = await newUi.settle();
  assert.equal(nNodes.find((n) => n.tag === "EgressPolicyWizardModal").open, false, "closing must not immediately reopen while autoOpenNew stays true");
  // Transitioning autoOpenNew false -> true opens once again
  newUi.render({ autoOpenNew: false });
  await newUi.settle();
  newUi.render({ autoOpenNew: true });
  nNodes = await newUi.settle();
  assert.equal(nNodes.find((n) => n.tag === "EgressPolicyWizardModal").open, true);

  // EgressPolicyWizardModal preserves local edits when parent re-renders with null / clone / empty fallback
  const modalUi = mountComponent("components/EgressPolicyWizardModal", "EgressPolicyWizardModal", {
    open: true,
    onClose() {},
    api: {},
    capabilities: null,
    existingPolicies: [],
    availableSessions: [],
    initialDraft: proposal,
    onCommitted() {},
  });
  let mNodes = await modalUi.settle();
  assert.match(textOf(mNodes.find((n) => n["data-testid"] === "egress-wizard-draft-capacity")), /\(2 \/ 128/);

  // User adds a 3rd destination locally
  mNodes.find((n) => n.dataTestId === "egress-wizard-host-combobox").onChange("pypi.org");
  mNodes = modalUi.render();
  mNodes.find((n) => n["data-testid"] === "egress-wizard-add-dest").onClick();
  mNodes = modalUi.render();
  assert.match(textOf(mNodes.find((n) => n["data-testid"] === "egress-wizard-draft-capacity")), /\(3 \/ 128/);

  // Parent re-renders with structurally equal copy, then null, then empty fallback -> local 3rd host stays!
  modalUi.render({ initialDraft: { ...proposal, destinations: proposal.destinations.map((d) => ({ ...d })) } });
  mNodes = await modalUi.settle();
  assert.match(textOf(mNodes.find((n) => n["data-testid"] === "egress-wizard-draft-capacity")), /\(3 \/ 128/);

  modalUi.render({ initialDraft: null });
  mNodes = await modalUi.settle();
  assert.match(textOf(mNodes.find((n) => n["data-testid"] === "egress-wizard-draft-capacity")), /\(3 \/ 128/);

  modalUi.render({ initialDraft: { selector: "tenant", destinations: [], ttlHours: 24 } });
  mNodes = await modalUi.settle();
  assert.match(textOf(mNodes.find((n) => n["data-testid"] === "egress-wizard-draft-capacity")), /\(3 \/ 128/);
});

// ===========================================================================
// 5. P2 — AUI-5159:
//    Reloading revoke destinations shows progress ONLY on Reload button,
//    disables Confirm WITHOUT loading/aria-busy, and reports dated retry failure.
// ===========================================================================

test("AUI-5159 [P2]: ConfirmDialog confirmDisabled & EgressView distinguish reload progress from revocation confirmation and announce failed reload retries (FR & EN)", async () => {
  // Part A: ConfirmDialog separates `confirmDisabled` from `loading`
  const cdUi = mountComponent("ui/Dialog", "ConfirmDialog", {
    open: true,
    onClose() {},
    onConfirm() {},
    title: "Revoke",
    body: "Body",
    confirmLabel: "Confirm revocation",
    confirmVariant: "danger",
    loading: false,
    confirmDisabled: true,
    dataTestId: "test-confirm",
  });
  let cdNodes = cdUi.render();
  const confirmBtnReloading = cdNodes.find((n) => n["data-testid"] === "test-confirm-confirm");
  const cancelBtnReloading = cdNodes.find((n) => n["data-testid"] === "test-confirm-cancel");
  assert.equal(confirmBtnReloading.disabled, true, "confirmDisabled must disable confirm button");
  assert.equal(confirmBtnReloading.loading, false, "confirmDisabled must NOT set loading/aria-busy");
  assert.equal(cancelBtnReloading.disabled, false, "cancel remains enabled while only reloading");
  assert.equal(cdNodes.find((n) => n["data-testid"] === "test-confirm-busy-status"), undefined);

  // When loading=true (actual revocation in flight): confirm has loading=true & disabled=true, busy notice shown
  cdNodes = cdUi.render({ loading: true, confirmDisabled: false });
  assert.equal(cdNodes.find((n) => n["data-testid"] === "test-confirm-confirm").loading, true);
  assert.equal(cdNodes.find((n) => n["data-testid"] === "test-confirm-confirm").disabled, true);
  assert.equal(cdNodes.find((n) => n["data-testid"] === "test-confirm-cancel").disabled, true);
  assert.ok(cdNodes.find((n) => n["data-testid"] === "test-confirm-busy-status"));

  // Part B: EgressView revocation drift -> reload pending vs failed retry vs confirmation busy
  let reloadDeferred = null;
  let inspectDeferred = null;
  let revokeCalled = 0;
  let listCalls = 0;

  const api = {
    egressPolicies: async () => {
      listCalls += 1;
      if (reloadDeferred) {
        const d = reloadDeferred;
        reloadDeferred = null;
        return d.promise;
      }
      // Keep returning stale rev 3 so rev 4 destinations remain unavailable
      return { version: 1, evaluated_at: NOW_ISO, items: [makePolicy({ revision: "3" })], read_receipt: RECEIPT };
    },
    egressSummary: async () => makeSummary(),
    resources: async () => ({ items: [], next_cursor: null }),
    inspectEgressPolicy: async () => {
      if (inspectDeferred) {
        const d = inspectDeferred;
        inspectDeferred = null;
        return d.promise;
      }
      return makeInspection({ head: { presence: "present", revision: 4, epoch: 3, state: "active" } });
    },
    revokeEgressPolicy: async () => {
      revokeCalled += 1;
      return {};
    },
  };

  const viewUi = mountComponent("views/EgressView", "EgressView", {
    api,
    context: makeAdminContext({
      egress_policies_read: tenantScope,
      egress_summary_read: tenantScope,
      egress_grant_revoke: tenantScope,
      resources_read: tenantScope,
    }),
    capabilities: null,
    refreshSignal: 0,
  });
  let vNodes = await viewUi.settle();

  // Open revoke on rev 3 -> confirm triggers drift to rev 4 with unavailable destinations
  vNodes.find((n) => n["data-testid"] === "egress-revoke-btn").onSelect();
  vNodes = viewUi.render();
  vNodes.find((n) => n.dataTestId === "egress-revoke-dialog").onConfirm();
  vNodes = await viewUi.settle();
  assert.ok(vNodes.find((n) => n["data-testid"] === "egress-revoke-destinations-unavailable"));

  // Start reload destinations -> keep promise pending!
  const pendingReload1 = deferred();
  reloadDeferred = pendingReload1;
  vNodes.find((n) => n["data-testid"] === "egress-revoke-reload-destinations-btn").onClick();
  vNodes = viewUi.render();

  const dialogWhileReload = vNodes.find((n) => n.dataTestId === "egress-revoke-dialog");
  const reloadBtnWhileReload = vNodes.find((n) => n["data-testid"] === "egress-revoke-reload-destinations-btn");
  assert.equal(dialogWhileReload.loading, false, "AUI-5159: ConfirmDialog loading must stay false during destination reload");
  assert.equal(dialogWhileReload.confirmDisabled, true, "AUI-5159: confirm button must be disabled during destination reload");
  assert.equal(reloadBtnWhileReload.loading, true, "AUI-5159: reload button itself must show loading state");
  assert.equal(reloadBtnWhileReload.disabled, true);

  // Confirming while reload is pending must be ignored
  dialogWhileReload.onConfirm();
  assert.equal(revokeCalled, 0);

  // Resolve reload still lagging at rev 3 -> must show explicit dated failure notice (attempt 1) in FR & EN
  pendingReload1.resolve({ version: 1, evaluated_at: NOW_ISO, items: [makePolicy({ revision: "3" })], read_receipt: RECEIPT });
  vNodes = await viewUi.settle();
  assert.equal(vNodes.find((n) => n.dataTestId === "egress-revoke-dialog").confirmDisabled, false);
  assert.equal(vNodes.find((n) => n["data-testid"] === "egress-revoke-reload-destinations-btn").loading, false);
  const failedStatusFr = vNodes.find((n) => n["data-testid"] === "egress-revoke-reload-failed-status");
  assert.ok(failedStatusFr, "failed reload retry must render explicit status notice");
  assert.equal(failedStatusFr.role, "status");
  assert.match(textOf(failedStatusFr), /\(1\).*rév\. 4/);

  vNodes = viewUi.setLocale("en");
  const failedStatusEn = vNodes.find((n) => n["data-testid"] === "egress-revoke-reload-failed-status");
  assert.match(textOf(failedStatusEn), /\(1\).*rev 4/);
  const failedRelativeTime = collectNodes(failedStatusEn.children).find((n) => n.tag === "RelativeTime");
  assert.ok(failedRelativeTime && typeof failedRelativeTime.iso === "string" && failedRelativeTime.iso.length > 0);
  vNodes = viewUi.setLocale("fr");

  // Second failed retry increments attempt counter to (2)
  const pendingReload2 = deferred();
  reloadDeferred = pendingReload2;
  vNodes.find((n) => n["data-testid"] === "egress-revoke-reload-destinations-btn").onClick();
  pendingReload2.reject(new Error("Temporary 503"));
  vNodes = await viewUi.settle();
  assert.match(textOf(vNodes.find((n) => n["data-testid"] === "egress-revoke-reload-failed-status")), /\(2\)/);

  // Verify the second waiting state: actual confirmation sets ConfirmDialog.loading=true while reload button has loading=false & disabled=true
  const pendingInspect = deferred();
  inspectDeferred = pendingInspect;
  vNodes.find((n) => n.dataTestId === "egress-revoke-dialog").onConfirm();
  vNodes = viewUi.render();
  assert.equal(vNodes.find((n) => n.dataTestId === "egress-revoke-dialog").loading, true);
  assert.equal(vNodes.find((n) => n.dataTestId === "egress-revoke-dialog").confirmDisabled, false);
  assert.equal(vNodes.find((n) => n["data-testid"] === "egress-revoke-reload-destinations-btn").loading, false);
  assert.equal(vNodes.find((n) => n["data-testid"] === "egress-revoke-reload-destinations-btn").disabled, true);
  pendingInspect.reject(new Error("Abort test cleanup"));
  await viewUi.settle();
  assert.ok(listCalls >= 3);
});

// ===========================================================================
// 6. P2 — AUI-5160:
//    KPI summary cards render as non-interactive divs (not dead buttons) when
//    their target tabs are absent from availableTabs, and omit filter promises.
// ===========================================================================

test("AUI-5160 [P2]: EgressSummaryKpiStrip & EgressView only render interactive KPI buttons for actually available tabs (FR & EN)", async () => {
  const kpiIds = [
    "egress-kpi-active-policies",
    "egress-kpi-pending-reviews",
    "egress-kpi-active-grants",
    "egress-kpi-denied-drops",
  ];

  // Coverage-only: ALL 4 KPI cards must be non-interactive <div> with no cursor-pointer and no filter jump promise
  const covOnlyUi = mountComponent("components/egress/EgressCoveragePanel", "EgressSummaryKpiStrip", {
    summary: makeSummary({ active_grants: 2, allowed_attempts: 0 }),
    availableTabs: ["coverage"],
    onJumpTab() {
      assert.fail("must not jump when tab unavailable");
    },
    onJumpActiveGrants() {
      assert.fail("must not jump to grants when unavailable");
    },
  });
  let nodes = covOnlyUi.render();
  for (const tid of kpiIds) {
    const card = nodes.find((n) => n["data-testid"] === tid);
    assert.ok(card, `missing ${tid}`);
    assert.equal(card.tag, "div", `AUI-5160: ${tid} must be a non-interactive div when target tab is absent`);
    assert.equal(card.onClick, undefined);
    assert.ok(!String(card.className ?? "").includes("cursor-pointer"));
  }
  const grantsCardFr = textOf(nodes.find((n) => n["data-testid"] === "egress-kpi-active-grants"));
  assert.match(grantsCardFr, /Actives uniquement/);
  assert.ok(!grantsCardFr.includes("ouvre le filtre"), "must not promise opening absent grants filter (FR)");

  nodes = covOnlyUi.setLocale("en");
  const grantsCardEn = textOf(nodes.find((n) => n["data-testid"] === "egress-kpi-active-grants"));
  assert.match(grantsCardEn, /Active only/);
  assert.ok(!grantsCardEn.includes("opens active filter"), "must not promise opening absent grants filter (EN)");

  // Also check allowed_attempts > 0 without grants tab
  nodes = covOnlyUi.render({ summary: makeSummary({ active_grants: 2, allowed_attempts: 5 }) });
  assert.ok(!textOf(nodes.find((n) => n["data-testid"] === "egress-kpi-active-grants")).includes("active filter"));

  // Coverage + Grants: ONLY active-grants card is an active <button>; the other 3 stay <div>
  let jumpedGrants = 0;
  const withGrantsUi = mountComponent("components/egress/EgressCoveragePanel", "EgressSummaryKpiStrip", {
    summary: makeSummary({ active_grants: 2, allowed_attempts: 0 }),
    availableTabs: ["coverage", "grants"],
    onJumpTab() {},
    onJumpActiveGrants: () => {
      jumpedGrants += 1;
    },
  });
  nodes = withGrantsUi.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-kpi-active-policies").tag, "div");
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-kpi-pending-reviews").tag, "div");
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-kpi-denied-drops").tag, "div");
  const activeGrantsBtn = nodes.find((n) => n["data-testid"] === "egress-kpi-active-grants");
  assert.equal(activeGrantsBtn.tag, "button");
  assert.match(textOf(activeGrantsBtn), /ouvre le filtre actives/);
  activeGrantsBtn.onClick();
  assert.equal(jumpedGrants, 1);

  // EgressView passes enabledTabIds as availableTabs to EgressSummaryKpiStrip
  const egressCovOnly = mountComponent("views/EgressView", "EgressView", {
    api: {
      egressSummary: async () => makeSummary(),
      egressCoverage: async () => makeCoverage(),
    },
    context: makeAdminContext({
      egress_coverage_read: tenantScope,
      egress_summary_read: tenantScope,
    }),
    capabilities: null,
    refreshSignal: 0,
  });
  const evNodes = await egressCovOnly.settle();
  const kpiStripNode = evNodes.find((n) => n.tag === "EgressSummaryKpiStrip");
  assert.ok(kpiStripNode);
  assert.deepEqual(kpiStripNode.availableTabs, ["coverage"]);
});

// ===========================================================================
// 7. P2 — AUI-5183:
//    Step 2 Back, Next, Explain & Apply buttons strictly match handler busy
//    and discardPromptOpen guards, and recover when explaining/prompt ends.
// ===========================================================================

test("AUI-5183 [P2]: Wizard Step 2 commands strictly align disabled state and handlers with explaining and discardPromptOpen (FR & EN)", async () => {
  let explainDeferred = null;
  let simCalls = 0;
  let explainCalls = 0;
  let inspectCalls = 0;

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
        summary_fr: "Valide avec avertissement",
        summary_en: "Valid with warning",
        checks: [],
        conflicts: [
          {
            code: "broad_ttl",
            severity: "warning",
            field: "ttl_hours",
            message_fr: "Durée longue",
            message_en: "Long duration",
            suggested_fix: "Reduce TTL to 4h",
          },
        ],
        normalized_destinations: req.destinations,
        read_receipt: RECEIPT,
      };
    },
    explainPolicy: () => {
      explainCalls += 1;
      explainDeferred = deferred();
      return explainDeferred.promise;
    },
    inspectEgressPolicy: async () => {
      inspectCalls += 1;
      return makeInspection({ head: { presence: "absent" } });
    },
  };

  const ui = mountComponent("components/EgressPolicyWizardModal", "EgressPolicyWizardModal", {
    open: true,
    onClose() {},
    api,
    capabilities: null,
    existingPolicies: [],
    availableSessions: [],
    initialDraft: {
      selector: "tenant",
      destinations: [{ host: "api.github.com", port: 443, protocol: "https" }],
      ttlHours: 168,
    },
    onCommitted() {},
  });
  let nodes = await ui.settle();
  // Advance to Step 2
  nodes.find((n) => n["data-testid"] === "egress-wizard-simulate-btn").onClick();
  nodes = await ui.settle();
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-step-2"));
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-back-btn").disabled, false);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-next-btn").disabled, false);

  // Start explainPolicy (stays pending)
  const explainP = nodes.find((n) => n["data-testid"] === "egress-wizard-ai-explain-btn").onClick();
  nodes = ui.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-back-btn").disabled, true, "Back must be disabled while explaining");
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-next-btn").disabled, true, "Next must be disabled while explaining");
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-ai-explain-btn").loading, true);

  // Direct handler calls while explaining must be ignored
  nodes.find((n) => n["data-testid"] === "egress-wizard-back-btn").onClick();
  await nodes.find((n) => n["data-testid"] === "egress-wizard-next-btn").onClick();
  nodes = ui.render();
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-step-2"));
  assert.equal(inspectCalls, 0);

  // Resolve explanation with valid proposal -> Back, Next & Apply become available again
  explainDeferred.resolve({
    version: 1,
    source: "deterministic",
    provider_label: null,
    auto_applied: false,
    explanation_fr: "Réduire la durée à 4h",
    explanation_en: "Reduce TTL to 4h",
    proposed_destinations: [{ host: "api.github.com", port: 443, protocol: "https" }],
    proposed_patch: {
      summary_fr: "Passer à 4h",
      summary_en: "Switch to 4h",
      remove_hosts: [],
      add_destinations: [],
      recommended_ttl_hours: 4,
    },
    server_validation: { valid: true, reason_code: "ok" },
    read_receipt: RECEIPT,
  });
  await explainP;
  nodes = ui.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-back-btn").disabled, false);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-next-btn").disabled, false);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-ai-explain-btn").disabled, false);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-apply-ai-btn").disabled, false);

  // Open discard prompt on Step 2 -> ALL Step 2 commands MUST be disabled AND handlers must no-op!
  nodes.find((n) => n["data-testid"] === "egress-wizard-cancel-btn").onClick();
  nodes = ui.render();
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-discard-confirm"));
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-back-btn").disabled, true);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-next-btn").disabled, true);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-ai-explain-btn").disabled, true);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-apply-ai-btn").disabled, true);

  const explainCallsBefore = explainCalls;
  const simCallsBefore = simCalls;
  await nodes.find((n) => n["data-testid"] === "egress-wizard-ai-explain-btn").onClick();
  await nodes.find((n) => n["data-testid"] === "egress-wizard-apply-ai-btn").onClick();
  assert.equal(explainCalls, explainCallsBefore, "explain handler must no-op while discardPromptOpen");
  assert.equal(simCalls, simCallsBefore, "applyAiProposal handler must no-op while discardPromptOpen");

  // Dismiss discard prompt ("Keep editing") -> commands recover in both EN & FR
  nodes = ui.setLocale("en");
  nodes.find((n) => n["data-testid"] === "egress-wizard-discard-cancel").onClick();
  nodes = ui.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-back-btn").disabled, false);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-next-btn").disabled, false);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-ai-explain-btn").disabled, false);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-apply-ai-btn").disabled, false);
});

// ===========================================================================
// 8. P3 — AUI-5184:
//    Editing or clearing bulkText invalidates stale bulkPendingIssues so
//    clearing & collapsing never claims "N entries kept to fix".
// ===========================================================================

test("AUI-5184 [P3]: Wizard bulk import clears stale pending issue reminders when textarea is cleared or edited and updates accurately on re-import (FR & EN)", async () => {
  const ui = mountComponent("components/EgressPolicyWizardModal", "EgressPolicyWizardModal", {
    open: true,
    onClose() {},
    api: {},
    capabilities: null,
    existingPolicies: [],
    availableSessions: [],
    initialDraft: null,
    onCommitted() {},
  });
  let nodes = await ui.settle();

  // Trigger partial bulk import (1 valid + 2 invalid)
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-toggle").onClick();
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-input").onChange({
    target: { value: "good.example.org:443\nbad1.example.org:70000\nbad2.example.org:0" },
  });
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-apply").onClick();
  nodes = ui.render();
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-issues")), /2 entrées conservées à corriger/);

  // 1) Open fix, clear textarea completely, then collapse -> issue reminder MUST be gone!
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-reopen-fix").onClick();
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-input").onChange({ target: { value: "" } });
  nodes = ui.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-issues"), undefined, "clearing bulkText immediately removes stale issues");
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-toggle").onClick();
  nodes = ui.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-issues"), undefined, "collapsing empty bulk panel must not show stale kept-to-fix banner");

  // Reopen confirms textarea is indeed empty
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-toggle").onClick();
  nodes = ui.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-input").value, "");

  // 2) Partial fix & re-validation: 1 valid + 2 bad -> edit 1 bad to valid -> stale issues clear on edit -> re-import leaves only 1 remaining issue (FR & EN)
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-input").onChange({
    target: { value: "second.example.org:443\nbad1.example.org:70000\nbad2.example.org:0" },
  });
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-apply").onClick();
  nodes = ui.render();
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-issues")), /2 entrées conservées à corriger/);

  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-reopen-fix").onClick();
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-input").onChange({
    target: { value: "fixed1.example.org:443\nbad2.example.org:0" },
  });
  nodes = ui.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-issues"), undefined, "editing bulkText invalidates prior issues immediately");

  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-apply").onClick();
  nodes = ui.render();
  const remainingFr = textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-issues"));
  assert.match(remainingFr, /1 entrée conservée à corriger/);
  assert.ok(remainingFr.includes("bad2.example.org:0") && !remainingFr.includes("bad1.example.org"));

  nodes = ui.setLocale("en");
  const remainingEn = textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-issues"));
  assert.match(remainingEn, /1 entry kept to fix/);

  // 3) Re-import where edited entry is still invalid updates issues to the NEW invalid entry
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-reopen-fix").onClick();
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-input").onChange({
    target: { value: "stillbad.example.org:99999" },
  });
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-apply").onClick();
  nodes = ui.render();
  const updatedEn = textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-issues"));
  assert.ok(updatedEn.includes("stillbad.example.org:99999") && !updatedEn.includes("bad2.example.org"));

  // 4) Final valid fix clears all issues
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-input").onChange({
    target: { value: "fixed2.example.org:443" },
  });
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-apply").onClick();
  nodes = ui.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-issues"), undefined);
});
