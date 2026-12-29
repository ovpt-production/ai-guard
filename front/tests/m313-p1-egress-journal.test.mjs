// M313 Phase 1 — Frontend Cluster C (CSS Cascade/Selects, Journal, Supervision, Egress/Policies, Wizard/Combobox/Dialog, human-api, human-display, supervision-model)
// Strict 1:1 RED->GREEN regression tests: one nominative test per id_r2.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { HumanApiClient } from "../src/human-api.ts";
import { humanConfigValue, humanEgressReason } from "../src/human-display.ts";
import * as supervisionModel from "../src/supervision-model.ts";
import { JOURNAL_MAX_EVENTS } from "../src/journal-store.ts";
import { broker, catalogue, context, identity as fixtureIdentity, resource, secondUuid, tenantScope, uuid, worker } from "./human-fixtures.mjs";

const _open = [];
afterEach(() => {
  while (_open.length) _open.pop().close();
});

const NOW_ISO = "2026-12-29T14:00:00Z";
const EARLIER_ISO = "2026-12-29T12:00:00Z";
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
    out.push({
      ...(node.props ?? {}),
      tag: node.type.name || "Component",
      componentFn: node.type,
      key: node.key,
    });
    const rendered = node.type(node.props ?? {});
    return collectNodes(rendered, out);
  }
  if (node.props) {
    out.push({
      ...node.props,
      tag: typeof node.type === "string" ? node.type : String(node.type),
      key: node.key,
    });
    for (const slot of ["title", "subtitle", "description", "action", "footer", "children"]) {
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
    memo: (fn) => Object.assign((p) => fn(p), { displayName: fn.name, __memoized: true }),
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
    exportsObj,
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

function makeEvent(n, overrides = {}) {
  const id = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  return {
    metadata: {
      id,
      kind: "control.guard_v1.evaluate",
      source: "guard_v1",
      received_at: `2026-12-29T10:${String(n % 60).padStart(2, "0")}:00Z`,
      provenance: "observed",
      coverage: "native",
      decision: "allow",
      actor_display_name: "Alice Martin",
      resource_display_name: `Session ${n}`,
      resource: { kind: "session", resource_id: `11111111-1111-4111-8111-${String(n).padStart(12, "0")}` },
      ...overrides,
    },
  };
}

function makeEgressAdminContext() {
  return {
    ...context(),
    operations: catalogue({
      egress_policies_read: ["granted", tenantScope, "available"],
      egress_attempts_read: ["granted", tenantScope, "available"],
      egress_grants_read: ["granted", tenantScope, "available"],
      egress_coverage_read: ["granted", tenantScope, "available"],
      egress_summary_read: ["granted", tenantScope, "available"],
      egress_grant_approve: ["granted", tenantScope, "available"],
      egress_grant_revoke: ["granted", tenantScope, "available"],
      resources_read: ["granted", tenantScope, "available"],
    }),
  };
}

function makeEgressSummary(overrides = {}) {
  return {
    version: 1,
    evaluated_at: NOW_ISO,
    default_deny_active: true,
    active_policies: 1,
    revoking_policies: 0,
    active_grants: 0,
    pending_reviews: 0,
    allowed_attempts: 2,
    denied_attempts: 1,
    direct_drops: 0,
    active_kill_switches: 0,
    read_receipt: RECEIPT,
    ...overrides,
  };
}

function makeSupervisionContext() {
  return {
    ...context(),
    operations: catalogue({
      workers_read: ["granted", tenantScope, "available"],
      brokers_read: ["granted", tenantScope, "available"],
      resources_read: ["granted", tenantScope, "available"],
      events_read_metadata: ["granted", tenantScope, "available"],
    }),
  };
}

const PRINCIPAL = { kind: "human_local", installation_id: "inst-1", account_id: "acc-1" };

function makeMockWindow(initialUrl) {
  const listeners = new Map();
  const stack = [{ url: initialUrl }];
  let idx = 0;
  return {
    stack,
    get currentUrl() {
      return stack[idx].url;
    },
    location: {
      protocol: "https:",
      get href() {
        return `https://guard.local${stack[idx].url}`;
      },
      get search() {
        const u = stack[idx].url;
        const q = u.indexOf("?");
        return q >= 0 ? u.slice(q) : "";
      },
      get pathname() {
        const u = stack[idx].url;
        const q = u.indexOf("?");
        return q >= 0 ? u.slice(0, q) : u;
      },
    },
    history: {
      state: null,
      pushState(_s, _t, nextUrl) {
        stack.splice(idx + 1);
        stack.push({ url: String(nextUrl) });
        idx = stack.length - 1;
      },
      replaceState(_s, _t, nextUrl) {
        stack[idx] = { url: String(nextUrl) };
      },
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };
}

// ===========================================================================
// 1. R2-VIS-B-004: CSS Cascade .ovpt-input / .pl-9 & .pl-10
// ===========================================================================
test("R2-VIS-B-004: components.css is layered and app.css guarantees >= 2.25rem inline-start padding for .ovpt-input.pl-9 and .pl-10", () => {
  const componentsCss = readFileSync(new URL("../src/styles/ovpt-v2/components.css", import.meta.url), "utf8");
  const appCss = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8");

  assert.match(componentsCss, /@layer\s+components\s*\{/, "components.css must wrap component rules in @layer components so Tailwind utilities win");
  assert.match(
    appCss,
    /:is\(\.ovpt-input,\s*\.ovpt-select\)\.pl-9\s*\{[^}]*padding-inline-start:\s*2\.25rem/s,
    "app.css must guarantee padding-inline-start: 2.25rem (36px) for .ovpt-input.pl-9 / .ovpt-select.pl-9",
  );
  assert.match(
    appCss,
    /:is\(\.ovpt-input,\s*\.ovpt-select\)\.pl-10\s*\{[^}]*padding-inline-start:\s*2\.5rem/s,
    "app.css must guarantee padding-inline-start: 2.5rem (40px) for .ovpt-input.pl-10 / .ovpt-select.pl-10",
  );
});

// ===========================================================================
// 2. R2-VIS-B-011: Select chevrons (Airgap SVG data-URI Light & Dark) + JournalView filter field
// ===========================================================================
test("R2-VIS-B-011: uniform airgap-safe <select> chevron styling Light/Dark and wider JournalView search input with short ellipsis placeholder", async () => {
  const componentsCss = readFileSync(new URL("../src/styles/ovpt-v2/components.css", import.meta.url), "utf8");
  const appCss = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8");

  for (const [name, css] of [["components.css", componentsCss], ["app.css", appCss]]) {
    assert.match(css, /appearance:\s*none;/, `${name} must reset native select appearance`);
    assert.match(css, /-webkit-appearance:\s*none;/, `${name} must include -webkit-appearance: none`);
    assert.match(css, /padding-inline-end:\s*2\.25rem;/, `${name} must reserve 2.25rem trailing padding for select chevron`);
    assert.match(css, /linear-gradient\(45deg,/, `${name} must render CSP-safe pure-CSS chevron without url()`);
    assert.match(css, /linear-gradient\(135deg,/, `${name} must render both chevron legs via pure-CSS linear-gradient`);
    assert.match(css, /\[data-theme="dark"\][^{]*\.ovpt-select/s, `${name} must adapt chevron stroke for dark theme`);
    assert.doesNotMatch(css, /url\(/i, `${name} must remain 100% self-contained & CSP-strict (zero url() in CSS)`);
  }

  const journalApi = {
    readBudgetStopped: false,
    recentEvents: async () => ({ items: [makeEvent(1)], next_cursor: null, live_cursor: null, read_receipt: RECEIPT }),
  };
  const ui = mountComponent("views/JournalView", "JournalView", {
    api: journalApi,
    context: { ...context(), operations: catalogue({ events_read_metadata: ["granted", tenantScope, "available"] }) },
    refreshSignal: 0,
  }, "fr");
  const nodes = await ui.settle();

  const searchInput = nodes.find((n) => n["data-testid"] === "journal-search-input");
  assert.equal(searchInput.placeholder, "Filtrer par type, acteur ou ressource…");
  assert.ok(!searchInput.placeholder.includes("..."), "must use typographic ellipsis, never ASCII ...");

  const searchWrapper = nodes.find((n) => n.tag === "div" && String(n.className ?? "").includes("min-w-[260px]") && String(n.className ?? "").includes("max-w-xl"));
  assert.ok(searchWrapper, "JournalView search wrapper must use flex-1 min-w-[260px] max-w-xl");

  const selects = nodes.filter((n) => n.tag === "select");
  assert.ok(selects.length >= 2);
  for (const sel of selects) {
    assert.ok(String(sel.className ?? "").includes("ovpt-select"), "JournalView selects must carry .ovpt-select class");
  }

  const enNodes = ui.setLocale("en");
  const enSearch = enNodes.find((n) => n["data-testid"] === "journal-search-input");
  assert.ok(enSearch.placeholder.endsWith("…") && !enSearch.placeholder.includes("..."));
  assert.ok(enSearch.placeholder.length <= 48, `EN placeholder should be concise, got: ${enSearch.placeholder}`);
});

// ===========================================================================
// 3. R2-V1-AUI-1741: EgressCoveragePanel newest-first 4 096 cap & truncation/empty wording
// ===========================================================================
test("R2-V1-AUI-1741: EgressCoveragePanel explicitly discloses newest-first 4 096 limit and potential truncation for both sources and empty queue", () => {
  const stripUi = mountComponent("components/egress/EgressCoveragePanel", "EgressSummaryKpiStrip", {
    summary: makeEgressSummary({ pending_reviews: 0 }),
    availableTabs: ["policies", "coverage", "pending", "grants", "denied"],
    onJumpTab: () => {},
  }, "fr");
  const stripNodes = stripUi.render();
  const pendingCard = stripNodes.find((n) => n.testId === "egress-kpi-pending-reviews" || n["data-testid"] === "egress-kpi-pending-reviews");
  const pendingText = `${pendingCard?.sublabel ?? ""} ${textOf(pendingCard)}`;
  assert.match(pendingText, /4\s?096/, "Empty pending queue sublabel must state the 4 096 cap explicitly");

  const scopeNote = textOf(stripNodes.find((n) => n["data-testid"] === "egress-summary-scope-note"));
  assert.match(scopeNote, /4\s?096.*plus récents/i, "Summary scope note must state newest 4 096 events");
  assert.match(scopeNote, /tronquée|non exhaustive/i, "Summary scope note must disclose truncation/non-exhaustiveness");

  const covUi = mountComponent("components/egress/EgressCoveragePanel", "EgressCoveragePanel", {
    coverage: null,
    summary: makeEgressSummary({ allowed_attempts: 0, denied_attempts: 0, pending_reviews: 0, direct_drops: 0 }),
    canCoverage: true,
    canSummary: true,
  }, "fr");
  const covNodes = covUi.render();
  const emptyBreakdown = textOf(covNodes.find((n) => n["data-testid"] === "egress-breakdown-empty"));
  const breakdownScope = textOf(covNodes.find((n) => n["data-testid"] === "egress-breakdown-scope-note"));
  assert.match(emptyBreakdown, /borné|non exhaustif/i, "Empty breakdown state must disclose bounded/non-exhaustive sample");
  assert.match(breakdownScope, /4\s?096/, "Breakdown scope note must specify the 4 096 newest decisions bound");
});

// ===========================================================================
// 4. R2-V1-AUI-1769: EgressPolicyWizardModal previewCacheRevisionMismatch when currentActivePolicy is null
// ===========================================================================
test("R2-V1-AUI-1769: EgressPolicyWizardModal raises previewCacheRevisionMismatch when local cache has no active policy but server reports one", async () => {
  const api = {
    simulatePolicy: async () => ({
      valid: true,
      summary_fr: "OK",
      summary_en: "OK",
      conflicts: [],
      checks: [],
      normalized_destinations: [{ host: "api.github.com", port: 443, protocol: "https" }],
    }),
    inspectEgressPolicy: async () => ({
      version: 1,
      evaluated_at: NOW_ISO,
      head: { presence: "present", revision: 7, epoch: 2, state: "active" },
      read_receipt: RECEIPT,
    }),
  };

  const ui = mountComponent("components/EgressPolicyWizardModal", "EgressPolicyWizardModal", {
    open: true,
    onClose: () => {},
    api,
    capabilities: null,
    existingPolicies: [], // local cache has NO active policy (currentActivePolicy === null)
    availableSessions: [],
    initialDraft: {
      selector: "tenant",
      destinations: [{ host: "api.github.com", port: 443, protocol: "https" }],
      ttlHours: 24,
    },
    onCommitted: () => {},
  }, "fr");

  let nodes = await ui.settle();
  // Advance Step 1 -> Step 2 (simulate)
  const simBtn = nodes.find((n) => n["data-testid"] === "egress-wizard-simulate-btn");
  assert.ok(simBtn, "simulate button must exist on step 1");
  await simBtn.onClick();
  nodes = await ui.settle();

  // Advance Step 2 -> Step 3 (inspect live revision)
  const toStep3Btn = nodes.find((n) => n["data-testid"] === "egress-wizard-next-btn");
  assert.ok(toStep3Btn, "step 3 button must exist on step 2");
  await toStep3Btn.onClick();
  nodes = await ui.settle();

  const warning = nodes.find((n) => n["data-testid"] === "egress-wizard-diff-stale-warning");
  assert.ok(warning, "previewCacheRevisionMismatch warning must render when currentActivePolicy is null but server reports rev 7");
  assert.match(textOf(warning), /rév\. 7/);
});

// ===========================================================================
// 5. R2-VIS-B-008: Selected preset contrast, Enterprise badge nowrap, Dialog scroll hint
// ===========================================================================
test("R2-VIS-B-008: selected preset uses primary text contrast, preset pills stay single-line nowrap, and Dialog renders subtle bottom scroll hint", async () => {
  const wizUi = mountComponent("components/EgressPolicyWizardModal", "EgressPolicyWizardModal", {
    open: true,
    onClose: () => {},
    api: {},
    capabilities: null,
    existingPolicies: [],
    availableSessions: [],
    initialDraft: { selector: "tenant", destinations: [], ttlHours: 1, presetId: "strict" },
    onCommitted: () => {},
  }, "fr");
  const wizNodes = await wizUi.settle();

  const strictCard = wizNodes.find((n) => n["data-testid"] === "egress-preset-strict");
  assert.ok(strictCard);
  const strictDesc = collectNodes(strictCard.children).find((n) => n.tag === "p");
  assert.ok(
    String(strictDesc?.className ?? "").includes("text-[var(--ovpt-text-primary)]"),
    `Selected preset description must use text-[var(--ovpt-text-primary)] for >= 4.5:1 WCAG AA contrast, got: ${strictDesc?.className}`,
  );

  const badgeRows = collectNodes(strictCard.children).filter(
    (n) => n.tag === "div" && String(n.className ?? "").includes("flex-nowrap") && String(n.className ?? "").includes("whitespace-nowrap"),
  );
  assert.ok(badgeRows.length >= 1, "Preset duration/hosts pill container must use flex-nowrap and whitespace-nowrap");

  const dlgUi = mountComponent("ui/Dialog", "NativeDialog", {
    open: true,
    onClose: () => {},
    title: "Test Dialog",
    children: "Body",
  }, "fr");
  const dlgNodes = dlgUi.render();
  const scrollHint = dlgNodes.find((n) => n["data-testid"] === "dialog-scroll-hint");
  assert.ok(scrollHint, "NativeDialog must render a subtle bottom scroll-hint gradient");
  assert.match(String(scrollHint.className ?? ""), /bg-gradient-to-t/);
  assert.match(String(scrollHint.className ?? ""), /pointer-events-none/);
});

// ===========================================================================
// 6. R2-VIS-B-012: Zero Jev/SSRF/Reçu jargon in FR + collapsed inline simulator on EgressView
// ===========================================================================
test("R2-VIS-B-012: removes Jev/SSRF/Reçu jargon in FR and collapses redundant inline simulator in EgressView behind link to /simulator", async () => {
  const jevLabelFr = humanConfigValue("jev_typesafe", "fr");
  assert.ok(!/\bjev\b/i.test(jevLabelFr), `FR label must not contain Jev, got: ${jevLabelFr}`);
  assert.equal(jevLabelFr, "Moteur d’analyse distant (TypeSafe)");

  const ssrfReasonFr = humanEgressReason("ssrf_blocked", "fr");
  assert.ok(!/ssrf/i.test(ssrfReasonFr), `FR reason must not contain SSRF jargon, got: ${ssrfReasonFr}`);
  assert.match(ssrfReasonFr, /réseau interne protégé/i);

  const jUi = mountComponent("views/JournalView", "JournalView", {
    api: {
      readBudgetStopped: false,
      recentEvents: async () => ({ items: [makeEvent(1)], next_cursor: null, live_cursor: null, read_receipt: RECEIPT }),
      journalTrends: async () => ({
        version: 1,
        window: "1h",
        evaluated_at: NOW_ISO,
        buckets: [{ start_at: EARLIER_ISO, end_at: NOW_ISO, counts: { allow: 1, deny: 0, review: 0, unspecified: 0 } }],
        read_receipt: RECEIPT,
      }),
    },
    context: {
      ...context(),
      operations: catalogue({
        events_read_metadata: ["granted", tenantScope, "available"],
        journal_trends_read: ["granted", tenantScope, "available"],
      }),
    },
    refreshSignal: 0,
  }, "fr");
  const jNodes = await jUi.settle();
  const techBtns = jNodes.filter((n) => n.tag === "TechDetailsButton");
  assert.ok(techBtns.length >= 2);
  for (const btn of techBtns) {
    assert.ok(!/Reçu de page|Reçu des tendances/.test(String(btn.label)), `Must rename receipt button, got: ${btn.label}`);
    assert.equal(btn.label, "Preuve d’intégrité");
  }

  const eUi = mountComponent("views/EgressView", "EgressView", {
    api: {
      egressPolicies: async () => ({ version: 1, evaluated_at: NOW_ISO, items: [], read_receipt: RECEIPT }),
      egressSummary: async () => makeEgressSummary(),
      resources: async () => ({ items: [], next_cursor: null }),
    },
    context: makeEgressAdminContext(),
    capabilities: null,
    refreshSignal: 0,
  }, "fr");
  const eNodes = await eUi.settle();
  const disclosure = eNodes.find((n) => n["data-testid"] === "egress-inline-simulator-disclosure");
  assert.ok(disclosure && disclosure.tag === "details", "Inline simulator must be collapsed inside a native <details> disclosure");
  assert.ok(!disclosure.open, "Inline simulator disclosure must be collapsed by default");
  const simLink = eNodes.find((n) => n["data-testid"] === "egress-open-full-simulator");
  assert.ok(simLink && simLink.href === "/simulator", "Must provide a direct link to /simulator");
});

// ===========================================================================
// 7. R2-V1-AUI-1573: HumanApiClient.listen emits onStatus("retrying") ONCE per retry attempt
// ===========================================================================
test("R2-V1-AUI-1573: HumanApiClient.listen notifies onStatus('retrying') exactly once per transport retry attempt", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const scheduled = [];
  globalThis.setTimeout = (fn, delay) => {
    const id = scheduled.length + 1;
    scheduled.push({ id, fn, delay, cleared: false });
    return id;
  };
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.clearTimeout = (id) => {
    const entry = scheduled.find((s) => s.id === id);
    if (entry) entry.cleared = true;
  };

  try {
    let fetchCalls = 0;
    const ctrl = new AbortController();
    const statuses = [];

    const origFetch = async (url) => {
      if (String(url).includes("/api/v1/human/identity")) {
        return Response.json(fixtureIdentity(), { status: 200 });
      }
      fetchCalls += 1;
      throw new TypeError("network drop");
    };
    const api = new HumanApiClient(
      "tok-1",
      { onAuthentication: () => {}, onContextInvalidated: () => {} },
      origFetch,
    );
    const id = await api.identity();
    api.selectContext(id.contexts[0].id);

    const listenPromise = api.listen(
      { view: "metadata", cursor: "cur-0", limit: 10 },
      ctrl.signal,
      () => {},
      (status) => {
        statuses.push(status);
        if (fetchCalls >= 3) ctrl.abort();
      },
    );

    // Flush 3 failed attempts via scheduled backoff timers (1000ms, 2000ms, 4000ms)
    for (let step = 0; step < 12 && fetchCalls < 3; step += 1) {
      await setImmediate();
      await setImmediate();
      const next = scheduled.find((s) => !s.cleared && !s.ran && s.delay >= 1000);
      if (next) {
        next.ran = true;
        next.fn();
      }
    }
    await setImmediate();
    await setImmediate();
    ctrl.abort();
    await listenPromise;
    api.close();

    assert.equal(fetchCalls, 3, "Should perform 3 fetch attempts");
    const retryingCount = statuses.filter((s) => s === "retrying").length;
    assert.equal(
      retryingCount,
      3,
      `Expected exactly 1 'retrying' per failed attempt (3 total), got ${retryingCount}: ${JSON.stringify(statuses)}`,
    );
    assert.equal(statuses[0], "connecting");
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
});

// ===========================================================================
// 8. R2-V1-AUI-1579: JournalView renders memoized <JournalEventRow /> with stable callbacks
// ===========================================================================
test("R2-V1-AUI-1579: JournalView actually renders memoized <JournalEventRow /> inside preparedRows.map with stable handlers", async () => {
  const ui = mountComponent("views/JournalView", "JournalView", {
    api: {
      readBudgetStopped: false,
      recentEvents: async () => ({ items: [makeEvent(1), makeEvent(2)], next_cursor: null, live_cursor: null, read_receipt: RECEIPT }),
    },
    context: { ...context(), operations: catalogue({ events_read_metadata: ["granted", tenantScope, "available"] }) },
    refreshSignal: 0,
  }, "fr");

  let nodes = await ui.settle();
  const rowNodes1 = nodes.filter((n) => n.componentFn === ui.exportsObj.JournalEventRow);
  assert.equal(rowNodes1.length, 2, "JournalView must render <JournalEventRow /> for each prepared row");

  // Trigger unrelated render (inspect drawer open) and verify callback reference stability
  rowNodes1[0].onInspect(rowNodes1[0].ev, rowNodes1[0].resIndex);
  nodes = ui.render();
  const rowNodes2 = nodes.filter((n) => n.componentFn === ui.exportsObj.JournalEventRow);
  assert.equal(rowNodes2.length, 2);
  assert.strictEqual(rowNodes2[0].onLimit, rowNodes1[0].onLimit, "onLimit callback must remain referentially stable");
  assert.strictEqual(rowNodes2[0].onInspect, rowNodes1[0].onInspect, "onInspect callback must remain referentially stable");
});

// ===========================================================================
// 9. R2-V1-AUI-1757: EgressView default-deny badge warning tone when summaryError is active
// ===========================================================================
test("R2-V1-AUI-1757: EgressView switches default-deny badge to warning tone with stale notice when summaryError is active", async () => {
  let failSummary = false;
  const api = {
    egressPolicies: async () => ({ version: 1, evaluated_at: NOW_ISO, items: [], read_receipt: RECEIPT }),
    egressSummary: async () => {
      if (failSummary) throw new Error("backend 503");
      return makeEgressSummary({ default_deny_active: true });
    },
    resources: async () => ({ items: [], next_cursor: null }),
  };

  const ui = mountComponent("views/EgressView", "EgressView", {
    api,
    context: makeEgressAdminContext(),
    capabilities: null,
    refreshSignal: 0,
  }, "fr");
  let nodes = await ui.settle();

  const initialBadge = nodes.find((n) => n["data-testid"] === "egress-default-deny-badge");
  assert.equal(initialBadge.tone, "emerald");

  // Subsequent summary refresh fails while previous summary stays cached
  failSummary = true;
  ui.render({ refreshSignal: 1 });
  nodes = await ui.settle();

  const staleBadge = nodes.find((n) => n["data-testid"] === "egress-default-deny-badge");
  assert.equal(staleBadge.tone, "amber", "Default-deny badge must switch to amber/warning when summaryError is active");
  assert.notEqual(staleBadge.tone, "emerald", "Never show green emerald badge while summaryError is set");
  assert.match(textOf(staleBadge), /périmé/i, "Badge text must explicitly mention stale snapshot");
});

// ===========================================================================
// 10. R2-V1-AUI-1784: Combobox & EgressPolicyWizardModal relay aria-invalid / aria-errormessage to focusable control
// ===========================================================================
test("R2-V1-AUI-1784: Combobox relays aria-invalid and aria-errormessage to focusable trigger and internal <input>, not parent <div>", async () => {
  const prevDoc = globalThis.document;
  globalThis.document = {
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  try {
    const cbUi = mountComponent("ui/Combobox", "Combobox", {
      id: "cb-test",
      value: "",
      onChange: () => {},
      options: [{ value: "api.github.com", label: "api.github.com" }],
      placeholder: "Pick",
      ariaLabel: "Host",
      ariaInvalid: true,
      ariaErrorMessage: "err-host",
      dataTestId: "cb-test",
    }, "fr");

    let cbNodes = cbUi.render();
    const trigger = cbNodes.find((n) => n.tag === "button" && n["data-testid"] === "cb-test");
    assert.equal(trigger["aria-invalid"], true, "Trigger button must carry aria-invalid=true");
    assert.equal(trigger["aria-errormessage"], "err-host", "Trigger button must carry aria-errormessage");

    // Open combobox -> internal focusable <input role="combobox"> must carry aria-invalid & aria-errormessage
    trigger.onClick();
    cbNodes = cbUi.render();
    const input = cbNodes.find((n) => n.tag === "input" && n.role === "combobox");
    assert.ok(input, "Internal combobox input must render when open");
    assert.equal(input["aria-invalid"], true, "Internal <input> must receive aria-invalid=true");
    assert.equal(input["aria-errormessage"], "err-host", "Internal <input> must receive aria-errormessage");

    // EgressPolicyWizardModal must pass ariaInvalid/ariaErrorMessage to Combobox, NOT on parent <div>
    const wizUi = mountComponent("components/EgressPolicyWizardModal", "EgressPolicyWizardModal", {
      open: true,
      onClose: () => {},
      api: {},
      capabilities: null,
      existingPolicies: [],
      availableSessions: [],
      onCommitted: () => {},
    }, "fr");
    let wizNodes = await wizUi.settle();
    // Click Add destination with empty host to trigger hostFieldError
    const addBtn = wizNodes.find((n) => n["data-testid"] === "egress-wizard-add-dest");
    assert.ok(addBtn);
    addBtn.onClick();
    wizNodes = wizUi.render();

    const hostCombobox = wizNodes.find((n) => n.tag === "Combobox" && n.dataTestId === "egress-wizard-host-combobox");
    assert.equal(hostCombobox.ariaInvalid, true, "Wizard must relay ariaInvalid to host Combobox");
    assert.equal(hostCombobox.ariaErrorMessage, "egress-wizard-host-error", "Wizard must relay ariaErrorMessage to host Combobox");

    const invalidDivs = wizNodes.filter((n) => n.tag === "div" && (n["aria-invalid"] || n["aria-errormessage"]));
    assert.equal(invalidDivs.length, 0, "Parent <div> containers must NOT carry aria-invalid or aria-errormessage");
    cbUi.close();
    wizUi.close();
  } finally {
    globalThis.document = prevDoc;
  }
});

// ===========================================================================
// 11. R2-V1-AUI-1575: Separate FILTER_ANNOUNCE_MS (500) & LIVE_BATCH_ANNOUNCE_MS (15000) + aria-live SSE & older page
// ===========================================================================
test("R2-V1-AUI-1575: supervision-model exports LIVE_BATCH_ANNOUNCE_MS=15000 distinct from FILTER_ANNOUNCE_MS=500 and JournalView batches live SSE announcements on 15s window", async () => {
  assert.equal(supervisionModel.FILTER_ANNOUNCE_MS, 500);
  assert.equal(supervisionModel.LIVE_BATCH_ANNOUNCE_MS, 15_000);

  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const timers = [];
  globalThis.setTimeout = (fn, delay) => {
    const t = { id: timers.length + 1, fn, delay, cleared: false };
    timers.push(t);
    return t.id;
  };
  globalThis.clearTimeout = (id) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.cleared = true;
  };

  try {
    let pushBatch;
    let pushStatus;
    const api = {
      readBudgetStopped: false,
      recentEvents: async (sel) => ({
        items: sel.cursor ? [makeEvent(10), makeEvent(11)] : [makeEvent(1)],
        next_cursor: sel.cursor ? null : "cur-older",
        live_cursor: "cur-live",
        read_receipt: RECEIPT,
      }),
      listen: (_sel, _sig, onBatch, onStatus) => {
        pushBatch = onBatch;
        pushStatus = onStatus;
        return new Promise(() => {});
      },
    };
    const ui = mountComponent("views/JournalView", "JournalView", {
      api,
      context: {
        ...context(),
        operations: catalogue({
          events_read_metadata: ["granted", tenantScope, "available"],
          events_stream: ["granted", tenantScope, "available"],
        }),
      },
      refreshSignal: 0,
    }, "fr");

    let nodes = await ui.settle();
    pushStatus("live");
    pushBatch({ items: [makeEvent(2)], has_more: false }, "cur-live-2");
    nodes = ui.render();

    const liveTimer = timers.find((t) => !t.cleared && t.delay === 15_000);
    assert.ok(liveTimer, "SSE live batch must schedule announcement on LIVE_BATCH_ANNOUNCE_MS (15000ms), not 500ms");

    // Second SSE batch within the same 15s window should be grouped into the single pending announcement
    pushBatch({ items: [makeEvent(3)], has_more: false }, "cur-live-3");
    nodes = ui.render();
    liveTimer.fn();
    nodes = ui.render();

    const liveAnn = textOf(nodes.find((n) => n["data-testid"] === "journal-live-announcement"));
    assert.match(liveAnn, /2 nouveaux événements reçus en direct/);

    // Loading older page also announces in aria-live
    const loadOlderBtn = nodes.find((n) => n["data-testid"] === "journal-load-older");
    await loadOlderBtn.onClick();
    nodes = await ui.settle();
    const olderAnn = textOf(nodes.find((n) => n["data-testid"] === "journal-live-announcement"));
    assert.match(olderAnn, /2 événements plus anciens chargés/);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
});

// ===========================================================================
// 12. R2-V1-AUI-1576: JournalView tracks headEvicted / cursorExpired in export menu & Markdown header
// ===========================================================================
test("R2-V1-AUI-1576: JournalView marks export menu and Markdown header partial when headEvicted or cursorExpired even with nextCursor=null", async () => {
  const realCreateObjectURL = URL.createObjectURL;
  const realRevokeObjectURL = URL.revokeObjectURL;
  const realDoc = globalThis.document;
  const downloadedBlobs = [];
  URL.createObjectURL = (blob) => {
    downloadedBlobs.push(blob);
    return "blob:test";
  };
  URL.revokeObjectURL = () => {};
  globalThis.document = {
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
    createElement: () => ({ click: () => {}, remove: () => {} }),
    body: { appendChild: () => {} },
  };

  try {
    // Page 1 returns JOURNAL_MAX_EVENTS items; page 2 returns 5 older items with next_cursor: null -> head is evicted!
    const page1Items = Array.from({ length: JOURNAL_MAX_EVENTS }, (_, i) => makeEvent(i + 1));
    const page2Items = Array.from({ length: 5 }, (_, i) => makeEvent(JOURNAL_MAX_EVENTS + i + 1));
    const api = {
      readBudgetStopped: false,
      recentEvents: async (sel) => ({
        items: sel.cursor ? page2Items : page1Items,
        next_cursor: sel.cursor ? null : "cur-page-2",
        live_cursor: null,
        read_receipt: RECEIPT,
      }),
    };
    const ui = mountComponent("views/JournalView", "JournalView", {
      api,
      context: { ...context(), operations: catalogue({ events_read_metadata: ["granted", tenantScope, "available"] }) },
      refreshSignal: 0,
    }, "fr");

    let nodes = await ui.settle();
    const olderBtn = nodes.find((n) => n["data-testid"] === "journal-load-older");
    await olderBtn.onClick();
    nodes = await ui.settle();

    // Now nextCursor is null AND trimmed is false, ONLY headEvicted is true!
    const exportScope = textOf(nodes.find((n) => n["data-testid"] === "journal-export-scope"));
    assert.match(exportScope, /Fenêtre partielle/i, `Export menu must still report partial window after head eviction, got: ${exportScope}`);

    const mdItem = nodes.find((n) => n["data-testid"] === "journal-export-md");
    mdItem.onSelect();
    assert.equal(downloadedBlobs.length, 1);
    const mdText = await downloadedBlobs[0].text();
    assert.match(mdText, /Fenêtre partielle/i, "Markdown header must report Fenêtre partielle when headEvicted is true");
  } finally {
    URL.createObjectURL = realCreateObjectURL;
    URL.revokeObjectURL = realRevokeObjectURL;
    globalThis.document = realDoc;
  }
});

// ===========================================================================
// 13. R2-V1-AUI-1580: JournalView defers focus restoration on clear-scope until reload finishes
// ===========================================================================
test("R2-V1-AUI-1580: JournalView defers focus restoration on clear-scope until the triggered reload completes", async () => {
  const reloads = [];
  const api = {
    readBudgetStopped: false,
    recentEvents: (sel) => {
      const d = deferred();
      reloads.push({ sel, d });
      return d.promise;
    },
  };
  const ui = mountComponent("views/JournalView", "JournalView", {
    api,
    context: { ...context(), operations: catalogue({ events_read_metadata: ["granted", tenantScope, "available"] }) },
    refreshSignal: 0,
  }, "fr");

  ui.render();
  reloads[0].d.resolve({ items: [makeEvent(1)], next_cursor: null, live_cursor: null, read_receipt: RECEIPT });
  let nodes = await ui.settle();

  // Limit to resource -> triggers reload #2
  nodes.find((n) => n["data-testid"] === "journal-limit-btn").onClick();
  nodes = ui.render();
  reloads[1].d.resolve({ items: [makeEvent(1)], next_cursor: null, live_cursor: null, read_receipt: RECEIPT });
  nodes = await ui.settle();

  // Attach focus spy to shownCount ref
  let focusCount = 0;
  const shownNode = nodes.find((n) => n["data-testid"] === "journal-shown-count");
  assert.ok(shownNode?.ref, "journal-shown-count must have a ref");
  shownNode.ref.current = { focus: () => { focusCount += 1; } };

  // Click "Retirer la limite" -> starts reload #3
  nodes.find((n) => n["data-testid"] === "journal-clear-scope-btn").onClick();
  // First render immediately after setScope(null): reload #3 has NOT resolved yet!
  nodes = ui.render();
  assert.equal(focusCount, 0, "Focus must NOT be restored prematurely before clear-scope reload starts/finishes");

  // Second render while loading=true
  nodes = ui.render();
  assert.equal(focusCount, 0, "Focus must NOT be restored while clear-scope reload is still loading");

  // Now resolve reload #3 -> focus must be restored exactly once!
  reloads[2].d.resolve({ items: [makeEvent(1)], next_cursor: null, live_cursor: null, read_receipt: RECEIPT });
  nodes = await ui.settle();
  assert.equal(focusCount, 1, "Focus must be restored to journal summary once clear-scope reload completes");
});

// ===========================================================================
// 14. R2-V1-AUI-1626: SupervisionView preserves dk/di during paginated load and shows explicit notice
// ===========================================================================
test("R2-V1-AUI-1626: SupervisionView preserves URL dk/di across pagination and displays explicit missing-page notice before URL deletion", async () => {
  const prevWindow = globalThis.window;
  const mockWin = makeMockWindow("/supervision?tab=workers&dk=worker&di=22222222-2222-4222-8222-222222222222");
  globalThis.window = mockWin;

  try {
    const w1 = worker({ worker_id: "11111111-1111-4111-8111-111111111111" });
    const w2 = worker({ worker_id: "22222222-2222-4222-8222-222222222222" });
    const api = {
      readBudgetStopped: false,
      workers: async (cursor) =>
        cursor
          ? { items: [w2], next_cursor: null, has_more: false }
          : { items: [w1], next_cursor: "cur-2", has_more: true },
      brokers: async () => ({ items: [], next_cursor: null }),
      resources: async () => ({ items: [], next_cursor: null }),
    };

    const ui = mountComponent("views/SupervisionView", "SupervisionView", {
      api,
      context: makeSupervisionContext(),
      principal: PRINCIPAL,
      refreshSignal: 0,
    }, "fr");

    let nodes = await ui.settle();
    // dk/di must STILL be preserved in URL
    assert.match(mockWin.currentUrl, /dk=worker/, "dk must be preserved in URL when item is not on page 1");
    assert.match(mockWin.currentUrl, /di=22222222-2222-4222-8222-222222222222/, "di must be preserved in URL");

    // Explicit notice must be rendered
    const notice = nodes.find((n) => n["data-testid"] === "supervision-url-detail-missing");
    assert.ok(notice, "Must render explicit missing-on-page URL detail notice");
    assert.match(textOf(notice), /Élément hors page courante ou introuvable/);

    // Load page 2 -> target worker arrives -> drawer opens automatically and notice disappears
    const moreBtn = nodes.find((n) => n["data-testid"] === "supervision-more-workers");
    await moreBtn.onClick();
    nodes = await ui.settle();
    const drawer = nodes.find((n) => n.dataTestId === "supervision-inspection-drawer");
    assert.equal(drawer.open, true, "Drawer must auto-open once paginated load fetches dk/di item");
    assert.equal(nodes.find((n) => n["data-testid"] === "supervision-url-detail-missing"), undefined);
    ui.close();
  } finally {
    globalThis.window = prevWindow;
  }
});

// ===========================================================================
// 15. R2-V1-AUI-1635: SupervisionView adapts InspectionDrawer labels per entity type
// ===========================================================================
test("R2-V1-AUI-1635: SupervisionView adapts InspectionDrawer entity-specific labels (Expiration for broker, Droits for resource)", async () => {
  const b1 = broker({ broker_id: "aaaa1111-1111-4111-8111-111111111111" });
  const r1 = { ...resource("44444444-4444-4444-8444-444444444444"), display_name: "Session Alpha" };
  const api = {
    readBudgetStopped: false,
    workers: async () => ({ items: [], next_cursor: null }),
    brokers: async () => ({ items: [b1], next_cursor: null }),
    resources: async () => ({ items: [r1], next_cursor: null }),
  };

  const ui = mountComponent("views/SupervisionView", "SupervisionView", {
    api,
    context: makeSupervisionContext(),
    principal: PRINCIPAL,
    refreshSignal: 0,
  }, "fr");

  let nodes = await ui.settle();
  const inspectBtns = nodes.filter((n) => n.tag === "Button" && textOf(n.children) === "Inspecter");
  assert.equal(inspectBtns.length, 2);

  // Inspect broker -> entity fields must label "Expiration"
  inspectBtns[0].onClick();
  nodes = ui.render();
  const brokerFields = nodes.find((n) => n["data-testid"] === "supervision-drawer-entity-fields");
  assert.ok(brokerFields, "Broker inspection drawer must render entity-specific summary fields");
  const brokerDts = collectNodes(brokerFields.children).filter((n) => n.tag === "dt").map((n) => textOf(n));
  assert.ok(brokerDts.includes("Expiration"), `Broker drawer must label Expiration, got: ${JSON.stringify(brokerDts)}`);

  // Inspect resource -> entity fields must label "Droits"
  inspectBtns[1].onClick();
  nodes = ui.render();
  const resFields = nodes.find((n) => n["data-testid"] === "supervision-drawer-entity-fields");
  assert.ok(resFields, "Resource inspection drawer must render entity-specific summary fields");
  const resDts = collectNodes(resFields.children).filter((n) => n.tag === "dt").map((n) => textOf(n));
  assert.ok(resDts.includes("Droits"), `Resource drawer must label Droits, got: ${JSON.stringify(resDts)}`);
});

// ===========================================================================
// 16. R2-V1-AUI-1754: EgressView disables "Charger plus" during loading / first-page refresh
// ===========================================================================
test("R2-V1-AUI-1754: EgressView disables Load more on attempts tabs while loading or tabLoading is active", async () => {
  let attemptDeferred = null;
  let attemptCalls = 0;
  const api = {
    egressPolicies: async () => ({ version: 1, evaluated_at: NOW_ISO, items: [], read_receipt: RECEIPT }),
    egressSummary: async () => makeEgressSummary(),
    resources: async () => ({ items: [], next_cursor: null }),
    egressAttempts: (query) => {
      attemptCalls += 1;
      if (attemptCalls === 1) {
        return Promise.resolve({
          version: 1,
          evaluated_at: NOW_ISO,
          items: [{
            attempt_id: "att-1",
            kind: "mediated",
            destination: "api.github.com:443",
            host: "api.github.com",
            port: 443,
            protocol: "https",
            session_label: "tenant",
            outcome: "allow",
            reason: "allowed_by_policy",
            connection_status: "connected",
            observed_at: NOW_ISO,
            audit_seq: "1",
            can_approve: false,
            bytes_up: null,
            bytes_down: null,
            duration_ms: null,
            decision_id: null,
            grant_id: null,
            session_id: null,
            worker_id: null,
            policy_source: null,
            connection_failure: null,
          }],
          has_more: true,
          next_cursor: "cur-old-1",
          read_receipt: RECEIPT,
        });
      }
      attemptDeferred = deferred();
      return attemptDeferred.promise;
    },
  };

  const ui = mountComponent("views/EgressView", "EgressView", {
    api,
    context: makeEgressAdminContext(),
    capabilities: null,
    refreshSignal: 0,
  }, "fr");

  let nodes = await ui.settle();
  // Switch to attempts tab (loads page 1)
  nodes.find((n) => n.tag === "Tabs.Root").onValueChange("attempts");
  nodes = await ui.settle();
  assert.equal(attemptCalls, 1);

  // Trigger a refresh (refreshSignal=1) -> tabLoading=true while previous page 1 remains displayed!
  ui.render({ refreshSignal: 1 });
  nodes = ui.render();
  const attemptsPanel = nodes.find((n) => n.tag === "EgressAttemptsPanel" && n.mode === "journal");
  assert.ok(attemptsPanel, "EgressAttemptsPanel should stay mounted with previous data during refresh");
  assert.equal(attemptsPanel.loadingMore, true, "loadingMore must be true (disabling Load more) while first-page refresh is in flight");

  // Calling onLoadMore during active refresh must be ignored (must NOT send stale cursor)
  const callsBeforeClick = attemptCalls;
  await attemptsPanel.onLoadMore();
  assert.equal(attemptCalls, callsBeforeClick, "Load more must not fire while refresh is in flight");
});

// ===========================================================================
// 17. R2-V1-AUI-1776: EgressPolicyWizardModal records undo snapshot when duration modified even with 0 destinations
// ===========================================================================
test("R2-V1-AUI-1776: applyPreset records undo snapshot when duration was locally modified even if destinations is empty", async () => {
  const ui = mountComponent("components/EgressPolicyWizardModal", "EgressPolicyWizardModal", {
    open: true,
    onClose: () => {},
    api: {},
    capabilities: null,
    existingPolicies: [],
    availableSessions: [],
    onCommitted: () => {},
  }, "fr");

  let nodes = await ui.settle();
  // Draft has 0 destinations; change TTL duration from 24h -> 4h
  const ttlSelect = nodes.find((n) => n["data-testid"] === "egress-wizard-ttl-select");
  assert.ok(ttlSelect);
  ttlSelect.onChange({ target: { value: "4" } });
  nodes = ui.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-ttl-select").value, "4");

  // Apply Strict preset (1h, 0 destinations) -> must record undo snapshot!
  nodes.find((n) => n["data-testid"] === "egress-preset-strict").onClick();
  nodes = ui.render();
  const undoBanner = nodes.find((n) => n["data-testid"] === "egress-wizard-preset-undo-banner");
  assert.ok(undoBanner, "Undo banner must appear when applying a preset over a locally modified duration even with 0 destinations");

  // Click Undo -> restores 4h duration!
  nodes.find((n) => n["data-testid"] === "egress-wizard-preset-undo-btn").onClick();
  nodes = ui.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-ttl-select").value, "4");
});

// ===========================================================================
// 18. R2-V1-AUI-2933: SupervisionView re-announces aria-live on global refreshSignal increment even with unchanged count
// ===========================================================================
test("R2-V1-AUI-2933: SupervisionView arms manualRefreshPendingRef on global refreshSignal increment to re-announce unchanged count", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const timers = [];
  globalThis.setTimeout = (fn, delay) => {
    const t = { id: timers.length + 1, fn, delay, cleared: false };
    timers.push(t);
    return t.id;
  };
  globalThis.clearTimeout = (id) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.cleared = true;
  };

  try {
    const w1 = worker({ worker_id: "11111111-1111-4111-8111-111111111111" });
    const api = {
      readBudgetStopped: false,
      workers: async () => ({ items: [w1], next_cursor: null }),
      brokers: async () => ({ items: [], next_cursor: null }),
      resources: async () => ({ items: [], next_cursor: null }),
    };

    const ui = mountComponent("views/SupervisionView", "SupervisionView", {
      api,
      context: makeSupervisionContext(),
      principal: PRINCIPAL,
      refreshSignal: 0,
    }, "fr");

    let nodes = await ui.settle();
    // Flush initial announcement timer
    for (const t of timers.splice(0)) if (!t.cleared) t.fn();
    nodes = ui.render();
    const initialLive = textOf(nodes.find((n) => n.role === "status" && n["aria-live"] === "polite"));
    assert.match(initialLive, /1 worker affiché sur 1 chargé/);

    // Global header refresh increments refreshSignal from 0 -> 1 with identical 1-worker count
    timers.length = 0;
    ui.render({ refreshSignal: 1 });
    nodes = await ui.settle();

    // Expect a repeat announcement sequence (clears then re-publishes after 100ms)
    const firstTimer = timers.find((t) => !t.cleared);
    assert.ok(firstTimer, "Global refreshSignal increment must schedule a fresh aria-live announcement even when count is unchanged");
    firstTimer.fn();
    nodes = ui.render();
    assert.equal(textOf(nodes.find((n) => n.role === "status" && n["aria-live"] === "polite")), "");

    const repeatTimer = timers.find((t) => !t.cleared && t !== firstTimer);
    assert.ok(repeatTimer, "Must schedule 100ms re-announcement timer");
    repeatTimer.fn();
    nodes = ui.render();
    assert.match(textOf(nodes.find((n) => n.role === "status" && n["aria-live"] === "polite")), /1 worker affiché sur 1 chargé/);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
});

// ===========================================================================
// 19. R2-V1-AUI-1634: SupervisionView replaces all residual FR "Heartbeat" with "Dernier signal"
// ===========================================================================
test("R2-V1-AUI-1634: SupervisionView replaces all residual FR Heartbeat labels with Dernier signal", async () => {
  const prevIncBroker = broker({
    broker_id: "aaaa1111-1111-4111-8111-111111111111",
    incarnation_id: "inc-new",
    last_heartbeat: {
      incarnation_id: "inc-old",
      sequence: "2",
      received_at: EARLIER_ISO,
      lease_expires_at: "2099-01-01T00:00:00Z",
      heartbeat_provenance: "declared",
      reception_provenance: "observed",
    },
  });
  const api = {
    readBudgetStopped: false,
    workers: async () => ({ items: [], next_cursor: null }),
    brokers: async () => ({ items: [prevIncBroker], next_cursor: null }),
    resources: async () => ({ items: [], next_cursor: null }),
  };

  const ui = mountComponent("views/SupervisionView", "SupervisionView", {
    api,
    context: makeSupervisionContext(),
    principal: PRINCIPAL,
    refreshSignal: 0,
  }, "fr");

  const nodes = await ui.settle();
  const signalCells = nodes.filter((n) => n.tag === "td" && n["data-label"] === "Dernier signal");
  assert.equal(signalCells.length, 1, "Broker signal cell must have FR data-label='Dernier signal'");
  assert.equal(nodes.filter((n) => n["data-label"] === "Heartbeat").length, 0, "Zero residual data-label='Heartbeat' in FR");
  assert.match(textOf(signalCells[0]), /Dernier signal d’une ancienne incarnation/);
  assert.ok(!textOf(signalCells[0]).includes("Heartbeat"), "Zero residual 'Heartbeat' string in FR broker cell");
});

// ===========================================================================
// 20. R2-V1-AUI-1668: Unique <h1 data-view-heading tabIndex={-1}> on JournalView, SupervisionView, EgressView
// ===========================================================================
test("R2-V1-AUI-1668: JournalView, SupervisionView and EgressView each expose a single <h1 data-view-heading tabIndex={-1}>", async () => {
  const views = [
    [
      "views/JournalView",
      "JournalView",
      {
        api: {
          readBudgetStopped: false,
          recentEvents: async () => ({ items: [], next_cursor: null, live_cursor: null, read_receipt: RECEIPT }),
        },
        context: { ...context(), operations: catalogue({ events_read_metadata: ["granted", tenantScope, "available"] }) },
        refreshSignal: 0,
      },
    ],
    [
      "views/SupervisionView",
      "SupervisionView",
      {
        api: {
          readBudgetStopped: false,
          workers: async () => ({ items: [], next_cursor: null }),
          brokers: async () => ({ items: [], next_cursor: null }),
          resources: async () => ({ items: [], next_cursor: null }),
        },
        context: makeSupervisionContext(),
        principal: PRINCIPAL,
        refreshSignal: 0,
      },
    ],
    [
      "views/EgressView",
      "EgressView",
      {
        api: {
          egressPolicies: async () => ({ version: 1, evaluated_at: NOW_ISO, items: [], read_receipt: RECEIPT }),
          egressSummary: async () => makeEgressSummary(),
          resources: async () => ({ items: [], next_cursor: null }),
        },
        context: makeEgressAdminContext(),
        capabilities: null,
        refreshSignal: 0,
      },
    ],
  ];

  for (const [path, name, props] of views) {
    const ui = mountComponent(path, name, props, "fr");
    const nodes = await ui.settle();
    const h1s = nodes.filter((n) => n.tag === "h1");
    assert.equal(h1s.length, 1, `${name} must render exactly one <h1>`);
    assert.equal(h1s[0]["data-view-heading"], true, `${name} <h1> must have data-view-heading`);
    assert.equal(h1s[0].tabIndex, -1, `${name} <h1> must have tabIndex={-1}`);
  }
});
