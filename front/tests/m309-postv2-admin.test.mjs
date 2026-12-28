import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { catalogue, context, principal } from "./human-fixtures.mjs";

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

function collectNodes(node, out = [], focusedTracker = null) {
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out, focusedTracker);
    return out;
  }
  if (!node || typeof node !== "object") return out;
  if (node.props) {
    const entry = {
      ...node.props,
      tag: typeof node.type === "string" ? node.type : String(node.type),
      key: node.key,
    };
    if (
      focusedTracker &&
      node.props.ref &&
      typeof node.props.ref === "object" &&
      "current" in node.props.ref
    ) {
      const refId = node.props.id ?? node.props["data-testid"] ?? entry.tag;
      node.props.ref.current = {
        id: refId,
        focus() {
          focusedTracker.lastFocusedId = refId;
        },
      };
    }
    out.push(entry);
    collectNodes(node.props.title, out, focusedTracker);
    collectNodes(node.props.subtitle, out, focusedTracker);
    collectNodes(node.props.description, out, focusedTracker);
    collectNodes(node.props.body, out, focusedTracker);
    collectNodes(node.props.action, out, focusedTracker);
    collectNodes(node.props.footer, out, focusedTracker);
    collectNodes(node.props.children, out, focusedTracker);
  }
  return out;
}

function textOf(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).filter(Boolean).join(" ");
  if (typeof node === "object" && node.props) {
    return [
      textOf(node.props.title),
      textOf(node.props.subtitle),
      textOf(node.props.description),
      textOf(node.props.body),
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

function accessibleNameOf(node) {
  if (!node) return "";
  if (typeof node["aria-label"] === "string" && node["aria-label"].trim()) {
    return node["aria-label"].trim();
  }
  return textOf(node).replace(/\s+/g, " ").trim();
}

function mountView(viewPath, exportName, initialProps, initialLocale = "fr") {
  const file = new URL(`../src/${viewPath}.tsx`, import.meta.url);
  const require = createRequire(file);
  const compiled = getCompiled(viewPath);

  const slots = [];
  const effectEntries = [];
  const pendingEffects = [];
  let cursorIdx = 0;
  let props = { ...initialProps };
  let currentLocale = initialLocale;
  const toasts = { success: [], error: [], info: [] };
  const focusedTracker = { lastFocusedId: null };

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

  const exportsObj = {};
  compiled(exportsObj, (spec) => {
    if (spec === "react") return { useState, useRef, useCallback, useMemo, useEffect, memo: (f) => f };
    if (spec === "lucide-react" || spec === "recharts") return new Proxy({}, { get: (_, k) => String(k) });
    if (spec.endsWith("i18n/index.tsx")) {
      return {
        useI18n: () => ({
          locale: currentLocale,
          t: (key) => I18N_MESSAGES[currentLocale]?.[key] ?? key,
        }),
      };
    }
    if (spec.endsWith("Toast.tsx")) {
      return {
        useToast: () => ({
          success: (title, description) => toasts.success.push({ title, description }),
          error: (title, description) => toasts.error.push({ title, description }),
          info: (title, description) => toasts.info.push({ title, description }),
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
    lastNodes = collectNodes(lastTree, [], focusedTracker);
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

  function setLocale(nextLocale) {
    currentLocale = nextLocale;
    render();
  }

  function close() {
    for (const entry of effectEntries) {
      if (entry?.cleanup) entry.cleanup();
    }
    effectEntries.length = 0;
  }

  const handle = {
    exports: exportsObj,
    render,
    settle,
    setLocale,
    close,
    toasts,
    focusedTracker,
    t: (key) => I18N_MESSAGES[currentLocale]?.[key] ?? key,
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

function makeRichFakeBrowser(initialEntries = ["/overview", "/providers"]) {
  const prevWindow = globalThis.window;
  const listeners = new Map();
  const stack = initialEntries.map((entry) =>
    typeof entry === "string" ? { state: null, url: entry } : { state: entry.state ?? null, url: entry.url },
  );
  let idx = stack.length - 1;

  const parseUrl = (raw) => {
    const qIdx = raw.indexOf("?");
    return {
      pathname: qIdx >= 0 ? raw.slice(0, qIdx) : raw,
      search: qIdx >= 0 ? raw.slice(qIdx) : "",
    };
  };

  const firePopState = () => {
    for (const fn of listeners.get("popstate") ?? []) {
      fn({ type: "popstate", state: stack[idx].state });
    }
  };

  const location = {
    protocol: "https:",
    get pathname() {
      return parseUrl(stack[idx].url).pathname;
    },
    get search() {
      return parseUrl(stack[idx].url).search;
    },
    get href() {
      return `https://dashboard.local${stack[idx].url}`;
    },
  };

  const history = {
    get length() {
      return stack.length;
    },
    get state() {
      return stack[idx].state;
    },
    pushState(state, _title, url) {
      stack.splice(idx + 1);
      stack.push({ state, url: String(url) });
      idx = stack.length - 1;
    },
    replaceState(state, _title, url) {
      stack[idx] = { state, url: String(url) };
    },
    back() {
      if (idx > 0) {
        idx -= 1;
        firePopState();
      }
    },
    forward() {
      if (idx < stack.length - 1) {
        idx += 1;
        firePopState();
      }
    },
  };

  globalThis.window = {
    location,
    history,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };

  return {
    stack,
    location,
    history,
    get index() {
      return idx;
    },
    get currentUrl() {
      return stack[idx].url;
    },
    navigatePopTo(url, state = null) {
      stack.splice(idx + 1);
      stack.push({ state, url });
      idx = stack.length - 1;
      firePopState();
    },
    restore() {
      globalThis.window = prevWindow;
    },
  };
}

function receipt() {
  return {
    request_id: "req-1",
    audit_event_id: "evt-1",
    received_at: "2026-12-27T10:00:00Z",
  };
}

function sampleProvider(id = "ovpt-c14-relay", overrides = {}) {
  return {
    id,
    display_name: "OVPT C14 Relay",
    provider_kind: "aifm_c14_relay",
    endpoint: "https://engine-v1.ovpt-aifm.svc.cluster.local:8447",
    placement_class: "sovereign_c14",
    enabled: true,
    source: "managed_relay",
    secret_status: "configured_in_vault",
    health: "healthy",
    updated_at: "2026-12-27T10:00:00Z",
    ...overrides,
  };
}

function sampleProvidersResponse(items = [sampleProvider()], overrides = {}) {
  return {
    version: 1,
    tenant_id: "tenant-a",
    can_manage: true,
    evaluated_at: "2026-12-27T10:00:00Z",
    items,
    read_receipt: receipt(),
    ...overrides,
  };
}

function sampleModelsResponse(overrides = {}) {
  return {
    version: 1,
    source: "c14_gateway_live",
    fetched_at: "2026-12-27T10:00:00Z",
    default_model_id: "astra-6.3",
    policy_allowed_model_ids: ["*"],
    models: [
      {
        id: "astra-6.3",
        display_name: "Astra 6.3",
        provider: "OVPT C14",
        capabilities: ["text", "streaming", "tools"],
        context_window: 200_000,
        status: "active",
        allowed_by_policy: true,
        is_default: true,
        model_source: "live_discovered",
        capabilities_declared: true,
        context_window_declared: true,
      },
    ],
    read_receipt: receipt(),
    ...overrides,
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

function makeAdminCtx(caps = ["read_metadata", "read_content", "export", "manage_memberships", "read_memberships"]) {
  return {
    ...context("d".repeat(64), "administration"),
    capabilities: caps,
    operations: catalogue({
      memberships_read: ["granted", "organization", "available"],
      memberships_manage: ["granted", "organization", "available"],
    }),
  };
}

// ============================================================================
// A. ProvidersAdminView (AUI-5164, AUI-5165, AUI-5166, AUI-5167)
// ============================================================================

test("AUI-5164: Closing locally opened provider editor pops history without duplicate list entries while preserving deep-link replaceState and URL filters", async () => {
  // 1. Open from list (create & edit), close clean, close via discard confirm, and close via save
  const browser = makeRichFakeBrowser(["/overview", "/providers?lang=fr&filter=active"]);
  try {
    const api = {
      enterpriseProviders: async () =>
        sampleProvidersResponse([sampleProvider("prov-a", { display_name: "Provider A" })]),
      enterpriseModels: async () => sampleModelsResponse(),
      patchEnterpriseProvider: async () => ({
        version: 1,
        provider: sampleProvider("prov-a", { display_name: "Provider A Saved" }),
        audit_event_id: "evt-save",
        audit_hash: "h-save",
      }),
    };

    const view = mountView("views/ProvidersAdminView", "ProvidersAdminView", { api, refreshSignal: 0 }, "fr");
    view.render();
    await view.settle();

    assert.equal(browser.index, 1);
    assert.equal(browser.currentUrl, "/providers?lang=fr&filter=active");

    // Open Create from list -> pushes entry marked with agProviderEditorFromList: true
    view.get("providers-add-btn").onClick();
    view.render();
    assert.equal(view.get("provider-editor-dialog").open, true);
    assert.equal(browser.index, 2);
    assert.equal(browser.history.state?.agProviderEditorFromList, true);
    assert.match(browser.location.search, /create=1/);
    assert.match(browser.location.search, /lang=fr/);
    assert.match(browser.location.search, /filter=active/);

    // Close intact form locally -> uses history.back() to return to idx=1 (NO duplicate list entry!)
    view.get("provider-cancel-btn").onClick();
    view.render();
    assert.equal(view.get("provider-editor-dialog").open, false);
    assert.equal(view.get("provider-discard-confirm").open, false);
    assert.equal(browser.index, 1);
    assert.equal(browser.currentUrl, "/providers?lang=fr&filter=active");

    // A single Browser Back immediately leaves /providers for /overview (never stuck on duplicate list entry)
    browser.history.back();
    view.render();
    assert.equal(browser.index, 0);
    assert.equal(browser.currentUrl, "/overview");

    // Return to /providers?lang=fr&filter=active and test Edit -> dirty close -> confirm discard
    browser.history.forward();
    view.render();
    assert.equal(browser.index, 1);
    view.get("provider-edit-prov-a").onClick();
    view.render();
    assert.equal(browser.index, 2);
    assert.equal(browser.history.state?.agProviderEditorFromList, true);

    view.get("provider-name-input").onChange({ target: { value: "Dirty Edit" } });
    view.render();
    view.get("provider-cancel-btn").onClick();
    view.render();
    assert.equal(view.get("provider-discard-confirm").open, true);

    view.get("provider-discard-confirm").onConfirm();
    view.render();
    assert.equal(view.get("provider-discard-confirm").open, false);
    assert.equal(view.get("provider-editor-dialog").open, false);
    assert.equal(browser.index, 1, "confirming local discard pops pushed entry instead of duplicating list");
    assert.equal(browser.currentUrl, "/providers?lang=fr&filter=active");

    // Test Edit -> save succeeds -> pops back to list cleanly without duplicate entry
    view.get("provider-edit-prov-a").onClick();
    view.render();
    assert.equal(browser.index, 2);
    view.get("provider-name-input").onChange({ target: { value: "Provider A Saved" } });
    view.render();
    await view.get("provider-editor-form").onSubmit({ preventDefault() {} });
    await view.settle();
    assert.equal(view.get("provider-editor-dialog").open, false);
    assert.equal(browser.index, 1, "saving locally opened editor pops back to list without duplicate entry");
    assert.equal(browser.currentUrl, "/providers?lang=fr&filter=active");
    view.close();
  } finally {
    browser.restore();
  }

  // 2. Direct deep-link arrival MUST still use replaceState (NOT history.back() leaving the page!)
  const deepBrowser = makeRichFakeBrowser(["/overview", "/providers?edit=prov-a&lang=fr&filter=active"]);
  try {
    const api = {
      enterpriseProviders: async () =>
        sampleProvidersResponse([sampleProvider("prov-a", { display_name: "Provider A" })]),
      enterpriseModels: async () => sampleModelsResponse(),
    };
    const view = mountView("views/ProvidersAdminView", "ProvidersAdminView", { api, refreshSignal: 0 }, "fr");
    view.render();
    await view.settle();

    assert.equal(view.get("provider-editor-dialog").open, true);
    assert.equal(deepBrowser.index, 1);

    // Closing deep-linked editor replaces URL with list URL while staying at idx=1 (does NOT jump back to /overview)
    view.get("provider-cancel-btn").onClick();
    view.render();
    assert.equal(view.get("provider-editor-dialog").open, false);
    assert.equal(deepBrowser.index, 1, "deep-linked editor close must use replaceState, not back()");
    assert.equal(deepBrowser.currentUrl, "/providers?lang=fr&filter=active");
    deepBrowser.history.back();
    assert.equal(deepBrowser.index, 0);
    assert.equal(deepBrowser.currentUrl, "/overview");
    view.close();
  } finally {
    deepBrowser.restore();
  }
});

test("AUI-5165: Browser Forward during discard arbitration restores active dirty draft without wiping it, and handles alternate popstate targets safely", async () => {
  const browser = makeRichFakeBrowser(["/providers"]);
  try {
    const provA = sampleProvider("prov-a", { display_name: "Provider A" });
    const provB = sampleProvider("prov-b", { display_name: "Provider B" });
    const api = {
      enterpriseProviders: async () => sampleProvidersResponse([provA, provB]),
      enterpriseModels: async () => sampleModelsResponse(),
    };

    const view = mountView("views/ProvidersAdminView", "ProvidersAdminView", { api, refreshSignal: 0 }, "fr");
    view.render();
    await view.settle();

    // 1. Create mode: dirty -> Back (discard dialog opens) -> Forward (returns to same create editor with draft intact!)
    view.get("providers-add-btn").onClick();
    view.render();
    view.get("provider-name-input").onChange({ target: { value: "Mon Nouveau Fournisseur" } });
    view.render();

    browser.history.back();
    view.render();
    assert.equal(view.get("provider-discard-confirm").open, true);
    assert.equal(view.get("provider-editor-dialog").open, false);

    // Forward before answering discard dialog -> closes discard dialog and re-shows editor with draft intact!
    browser.history.forward();
    view.render();
    assert.equal(view.get("provider-discard-confirm").open, false, "returning to same editor closes discard dialog");
    assert.equal(view.get("provider-editor-dialog").open, true, "editor reopens cleanly");
    assert.equal(
      view.get("provider-name-input").value,
      "Mon Nouveau Fournisseur",
      "create draft MUST NOT be wiped on Forward during discard arbitration",
    );

    // Discard create cleanly to test edit mode
    browser.history.back();
    view.render();
    view.get("provider-discard-confirm").onConfirm();
    view.render();
    assert.equal(view.get("provider-editor-dialog").open, false);

    // 2. Edit mode: dirty prov-a -> Back -> Forward restores prov-a draft intact
    view.get("provider-edit-prov-a").onClick();
    view.render();
    view.get("provider-name-input").onChange({ target: { value: "Provider A Brouillon" } });
    view.render();

    browser.history.back();
    view.render();
    assert.equal(view.get("provider-discard-confirm").open, true);

    browser.history.forward();
    view.render();
    assert.equal(view.get("provider-discard-confirm").open, false);
    assert.equal(view.get("provider-editor-dialog").open, true);
    assert.equal(view.get("provider-id-input").value, "prov-a");
    assert.equal(
      view.get("provider-name-input").value,
      "Provider A Brouillon",
      "edit draft MUST NOT be wiped on Forward during discard arbitration",
    );

    // 3. Alternate target during arbitration: Back -> popstate to ?edit=prov-b MUST NOT wipe prov-a draft until confirmed!
    browser.history.back();
    view.render();
    assert.equal(view.get("provider-discard-confirm").open, true);

    browser.navigatePopTo("/providers?edit=prov-b");
    view.render();
    assert.equal(view.get("provider-discard-confirm").open, true, "discard dialog remains open for alternate target");
    assert.equal(view.get("provider-editor-dialog").open, false);

    // Cancelling discard restores prov-a with its untouched draft!
    view.get("provider-discard-confirm").onClose();
    view.render();
    assert.equal(view.get("provider-editor-dialog").open, true);
    assert.equal(view.get("provider-id-input").value, "prov-a");
    assert.equal(view.get("provider-name-input").value, "Provider A Brouillon");

    // Going to ?edit=prov-b and CONFIRMING discard opens prov-b cleanly!
    browser.navigatePopTo("/providers?edit=prov-b");
    view.render();
    assert.equal(view.get("provider-discard-confirm").open, true);
    view.get("provider-discard-confirm").onConfirm();
    view.render();
    assert.equal(view.get("provider-discard-confirm").open, false);
    assert.equal(view.get("provider-editor-dialog").open, true);
    assert.equal(view.get("provider-id-input").value, "prov-b");
    assert.equal(view.get("provider-name-input").value, "Provider B");
    view.close();
  } finally {
    browser.restore();
  }
});

test("AUI-5166: Provider validation summary derives dynamically from remaining fieldErrors and stays separate from server saveError", async () => {
  const api = {
    enterpriseProviders: async () => sampleProvidersResponse(),
    enterpriseModels: async () => sampleModelsResponse(),
    createEnterpriseProvider: async () => {
      throw new Error("backend conflict 409");
    },
  };

  const view = mountView("views/ProvidersAdminView", "ProvidersAdminView", { api, refreshSignal: 0 }, "fr");
  view.render();
  await view.settle();

  view.get("providers-add-btn").onClick();
  view.render();

  // Trigger client validation on empty form -> id, name, endpoint flagged + summary shown
  await view.get("provider-editor-form").onSubmit({ preventDefault() {} });
  view.render();
  assert.ok(view.get("provider-id-error"));
  assert.ok(view.get("provider-name-error"));
  assert.ok(view.get("provider-endpoint-error"));
  assert.ok(view.get("provider-validation-summary"), "validation summary must appear when fields have errors");
  assert.equal(view.get("provider-form-error"), undefined, "server saveError must remain absent on client validation");

  // Partial fix (id + name): summary MUST stay visible because endpoint is still flagged
  view.get("provider-id-input").onChange({ target: { value: "valid-provider" } });
  view.get("provider-name-input").onChange({ target: { value: "Valid Provider" } });
  view.render();
  assert.equal(view.get("provider-id-error"), undefined);
  assert.equal(view.get("provider-name-error"), undefined);
  assert.ok(view.get("provider-endpoint-error"));
  assert.ok(view.get("provider-validation-summary"), "summary must remain while at least one field error exists");

  // Final fix (endpoint): summary MUST disappear automatically without re-submitting!
  view.get("provider-endpoint-input").onChange({ target: { value: "https://provider.internal:8443" } });
  view.render();
  assert.equal(view.get("provider-endpoint-error"), undefined);
  assert.equal(
    view.get("provider-validation-summary"),
    undefined,
    "validation summary must disappear automatically once the last field error is cleared",
  );

  // Server save failure displays distinct saveError without resurrecting validation summary
  await view.get("provider-editor-form").onSubmit({ preventDefault() {} });
  await view.settle();
  assert.equal(view.get("provider-validation-summary"), undefined);
  assert.ok(view.get("provider-form-error"), "server save error must appear in dedicated alert");

  // EN check: validation summary updates cleanly in English too
  view.setLocale("en");
  view.get("provider-endpoint-input").onChange({ target: { value: "not-a-url" } });
  view.render();
  await view.get("provider-editor-form").onSubmit({ preventDefault() {} });
  view.render();
  assert.match(textOf(view.get("provider-validation-summary")), /Fix the highlighted fields/);
  assert.equal(view.get("provider-form-error"), undefined);
  view.get("provider-endpoint-input").onChange({ target: { value: "https://provider.internal:8443" } });
  view.render();
  assert.equal(view.get("provider-validation-summary"), undefined);
});

test("AUI-5167: All three refresh buttons in ProvidersAdminView have distinct accessible names containing their visible labels in FR and EN", async () => {
  const api = {
    enterpriseProviders: async () => sampleProvidersResponse(),
    enterpriseModels: async () => sampleModelsResponse(),
  };

  const view = mountView("views/ProvidersAdminView", "ProvidersAdminView", { api, refreshSignal: 0 }, "fr");
  view.render();
  await view.settle();

  for (const locale of ["fr", "en"]) {
    view.setLocale(locale);
    const ids = ["providers-refresh-btn", "models-retry-btn", "providers-retry-btn"];
    const buttons = ids.map((id) => view.get(id));
    for (let i = 0; i < ids.length; i += 1) {
      assert.ok(buttons[i], `${ids[i]} must exist in ${locale}`);
    }

    const names = buttons.map((btn) => accessibleNameOf(btn));
    const visibleLabels = buttons.map((btn) => textOf(btn).replace(/\s+/g, " ").trim());

    // WCAG 2.5.3 Label in Name: every accessible name must contain/start with its visible label
    for (let i = 0; i < ids.length; i += 1) {
      assert.ok(visibleLabels[i].length > 0, `${ids[i]} must have non-empty visible label in ${locale}`);
      assert.ok(
        names[i].toLowerCase().startsWith(visibleLabels[i].toLowerCase()),
        `WCAG 2.5.3 (${locale}): ${ids[i]} accessible name "${names[i]}" must start with visible label "${visibleLabels[i]}"`,
      );
    }

    // All three accessible names must be strictly distinct
    assert.equal(
      new Set(names).size,
      3,
      `all 3 refresh buttons must have distinct accessible names in ${locale}, got: ${JSON.stringify(names)}`,
    );

    if (locale === "fr") {
      assert.equal(names[0], "Actualiser tout");
      assert.equal(names[1], "Actualiser les modèles");
      assert.equal(names[2], "Actualiser les fournisseurs");
    } else {
      assert.equal(names[0], "Refresh all");
      assert.equal(names[1], "Refresh models");
      assert.equal(names[2], "Refresh providers");
    }
  }
});

// ============================================================================
// B. UsersView (AUI-5168, AUI-5169, AUI-5170)
// ============================================================================

test("AUI-5168: UsersView global search button accessible name starts with its exact visible label in FR and EN (WCAG 2.5.3)", async () => {
  const api = {
    memberships: async () => ({ items: [makeMember(1, { display_name: "Alice" })], next_cursor: null }),
  };

  for (const locale of ["fr", "en"]) {
    const view = mountView(
      "views/UsersView",
      "UsersView",
      { api, context: makeAdminCtx(), refreshSignal: 0, onContextChanged: () => {} },
      locale,
    );
    view.render();
    await view.settle();

    const btn = view.get("users-server-search-btn");
    assert.ok(btn, `users-server-search-btn must render in ${locale}`);
    const visible = textOf(btn).replace(/\s+/g, " ").trim();
    const accName = accessibleNameOf(btn);
    const constraintsText = textOf(view.get("users-search-constraints"));

    assert.ok(
      accName.toLowerCase().startsWith(visible.toLowerCase()),
      `WCAG 2.5.3 (${locale}): accessible name "${accName}" must start with visible label "${visible}"`,
    );
    assert.match(btn["aria-describedby"] ?? "", /users-search-constraints/);
    assert.ok(
      constraintsText.includes(visible),
      `scope description (${locale}) must reference exact visible button label "${visible}"`,
    );

    if (locale === "fr") {
      assert.equal(visible, "Rechercher sur le contrôle");
      assert.equal(accName, "Rechercher sur le contrôle (tout le registre)");
    } else {
      assert.equal(visible, "Search on server");
      assert.equal(accName, "Search on server (entire registry)");
    }
    view.close();
  }
});

test("AUI-5169: UsersView capabilities disclosure uses singular for 1 capability, plural for 2+, and renders no disclosure control for 0 capabilities in FR and EN", async () => {
  const members = [
    makeMember(1, { display_name: "Zéro Droit", capabilities: [] }),
    makeMember(2, { display_name: "Une Capacité", capabilities: ["read_metadata"] }),
    makeMember(3, { display_name: "Deux Capacités", capabilities: ["read_metadata", "read_content"] }),
  ];
  const api = {
    memberships: async () => ({ items: members, next_cursor: null }),
  };

  for (const locale of ["fr", "en"]) {
    const view = mountView(
      "views/UsersView",
      "UsersView",
      { api, context: makeAdminCtx(), refreshSignal: 0, onContextChanged: () => {} },
      locale,
    );
    view.render();
    await view.settle();

    // 0 capabilities -> badge only, NO disclosure button (only 2 <details> for members 2 & 3)
    const emptyBadges = view.all("users-caps-empty");
    assert.equal(emptyBadges.length, 1, `exactly 1 empty capabilities badge in ${locale}`);
    const details = view.all("users-caps-details");
    assert.equal(details.length, 2, `0 capabilities must not render a disclosure control in ${locale}`);

    const summaries = view.nodes.filter((n) => n.tag === "summary");
    assert.equal(summaries.length, 2);

    const singleSummary = summaries[0];
    const pluralSummary = summaries[1];
    const singleVisible = textOf(singleSummary).replace(/\s+/g, " ").trim();
    const pluralVisible = textOf(pluralSummary).replace(/\s+/g, " ").trim();
    const singleName = accessibleNameOf(singleSummary);
    const pluralName = accessibleNameOf(pluralSummary);

    if (locale === "fr") {
      assert.equal(singleVisible, "1 capacité");
      assert.equal(singleName, "Consulter 1 capacité de Une Capacité");
      assert.doesNotMatch(singleName, /les 1 capacités|1 capacités/);
      assert.ok(singleName.includes(singleVisible));

      assert.equal(pluralVisible, "2 capacités");
      assert.equal(pluralName, "Consulter les 2 capacités de Deux Capacités");
      assert.ok(pluralName.includes(pluralVisible));
    } else {
      assert.equal(singleVisible, "1 capability");
      assert.equal(singleName, "Inspect 1 capability for Une Capacité");
      assert.doesNotMatch(singleName, /1 capabilities/);
      assert.ok(singleName.includes(singleVisible));

      assert.equal(pluralVisible, "2 capabilities");
      assert.equal(pluralName, "Inspect 2 capabilities for Deux Capacités");
      assert.ok(pluralName.includes(pluralVisible));
    }
    view.close();
  }
});

test("AUI-5170: Resetting or rebasing membership draft after revision conflict exits confirmRemoveAll step and re-enables editor controls", async () => {
  const mV3 = makeMember(1, { display_name: "Camille", revision: "3", active: true, capabilities: ["read_metadata"] });
  const mV4Active = makeMember(1, {
    display_name: "Camille",
    revision: "4",
    active: true,
    capabilities: ["read_metadata", "read_content"],
  });
  const mV5Inactive = makeMember(1, {
    display_name: "Camille",
    revision: "5",
    active: false,
    capabilities: ["read_metadata"],
  });

  let currentServerMember = mV3;
  const api = {
    memberships: async () => ({ items: [currentServerMember], next_cursor: null }),
  };

  const view = mountView(
    "views/UsersView",
    "UsersView",
    { api, context: makeAdminCtx(), refreshSignal: 0, onContextChanged: () => {} },
    "fr",
  );
  view.render();
  await view.settle();

  // Open editor, deactivate active member -> enter step 2 confirmRemoveAll
  view.get("users-edit-btn").onClick();
  view.render();
  view.nodes.find((n) => n.tag === "ToggleSwitch").onCheckedChange(false);
  view.render();
  const saveBtn = () => view.nodes.find((n) => n.tag === "Button" && textOf(n).trim() === view.t("saveChanges"));
  saveBtn().onClick();
  view.render();

  assert.ok(view.get("users-confirm-remove-all-panel"), "step-2 confirmation panel must be active");
  assert.ok(view.get("users-confirm-remove-all-submit"), "step-2 footer submit must be active");
  assert.equal(view.nodes.find((n) => n.tag === "ToggleSwitch").disabled, true, "toggle locked during step-2 confirm");

  // Background reload detects new revision "4" while confirmRemoveAll is true
  currentServerMember = mV4Active;
  view.render({ refreshSignal: 1 });
  await view.settle();
  assert.ok(view.get("users-edit-conflict-panel"), "conflict panel must announce revision 4");

  // Click "Repartir de la révision 4" -> MUST exit confirmRemoveAll, hide warning/panel, restore footer & unlock fields!
  view.get("users-conflict-reset-draft").onClick();
  view.render();

  assert.equal(view.get("users-edit-conflict-panel"), undefined, "conflict panel cleared after reset");
  assert.equal(
    view.get("users-confirm-remove-all-panel"),
    undefined,
    "confirmRemoveAll panel MUST be cleared after resetting draft to latest revision",
  );
  assert.equal(
    view.get("users-edit-removes-all-warning"),
    undefined,
    "full removal warning MUST disappear when draft matches active revision 4",
  );
  assert.equal(view.get("users-confirm-remove-all-submit"), undefined, "step-2 footer must revert to standard footer");
  assert.equal(view.get("users-confirm-remove-all-back"), undefined, "step-2 back button must be gone");
  assert.ok(saveBtn(), "standard Save Changes button must be restored in footer");
  assert.equal(
    view.nodes.find((n) => n.tag === "ToggleSwitch").disabled,
    false,
    "ToggleSwitch MUST be re-enabled after resetting draft",
  );
  const editableCheckboxes = view.nodes.filter((n) => n.tag === "input" && n.type === "checkbox");
  assert.equal(editableCheckboxes[0].disabled, false, "editable capability checkboxes MUST be re-enabled");

  // Also verify rebasing draft onto an already-inactive revision exits confirmRemoveAll cleanly
  view.nodes.find((n) => n.tag === "ToggleSwitch").onCheckedChange(false);
  view.render();
  saveBtn().onClick();
  view.render();
  assert.ok(view.get("users-confirm-remove-all-panel"));

  currentServerMember = mV5Inactive;
  view.render({ refreshSignal: 2 });
  await view.settle();
  assert.ok(view.get("users-edit-conflict-panel"));

  view.get("users-conflict-rebase-draft").onClick();
  view.render();
  assert.equal(view.get("users-confirm-remove-all-panel"), undefined, "rebasing onto new revision exits step-2 confirm");
  assert.equal(view.get("users-edit-removes-all-warning"), undefined, "no removal warning when base is already inactive");
  assert.equal(view.nodes.find((n) => n.tag === "ToggleSwitch").disabled, false, "ToggleSwitch unlocked after rebase");
});
