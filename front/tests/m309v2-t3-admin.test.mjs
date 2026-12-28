import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { HumanApiError } from "../src/human-api.ts";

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
  if (Array.isArray(node)) return node.map(textOf).join(" ");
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeBrowser(initialUrl = "/providers") {
  const prevWindow = globalThis.window;
  const listeners = new Map();
  const parseUrl = (raw) => {
    const qIdx = raw.indexOf("?");
    return {
      pathname: qIdx >= 0 ? raw.slice(0, qIdx) : raw,
      search: qIdx >= 0 ? raw.slice(qIdx) : "",
    };
  };
  const stack = [{ state: null, url: initialUrl }];
  let idx = 0;

  const location = {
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
        for (const fn of listeners.get("popstate") ?? []) fn({ state: stack[idx].state });
      }
    },
    forward() {
      if (idx < stack.length - 1) {
        idx += 1;
        for (const fn of listeners.get("popstate") ?? []) fn({ state: stack[idx].state });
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

function adminContext(capabilities = ["manage_memberships", "read_metadata"]) {
  const operations = [];
  if (capabilities.includes("manage_memberships")) {
    operations.push({
      operation: "memberships_manage",
      permission: "granted",
      scope: "organization",
      availability: "available",
    });
  }
  if (capabilities.includes("manage_grants")) {
    operations.push({
      operation: "grants_manage",
      permission: "granted",
      scope: "organization",
      availability: "available",
    });
  }
  if (capabilities.includes("approve_egress")) {
    operations.push({
      operation: "egress_grant_approve",
      permission: "granted",
      scope: "tenant",
      availability: "available",
    });
  }
  return {
    id: "ctx-1",
    tenant_id: "tenant-a",
    organization_scope: "org-a",
    mode: "administration",
    capabilities,
    membership_revision: "1",
    authorization_version: "a".repeat(64),
    expires_at: "2027-01-01T00:00:00Z",
    operations,
  };
}

function samplePolicyResponse(overrides = {}) {
  return {
    version: 1,
    tenant_id: "tenant-a",
    can_manage: true,
    policy: {
      instance_lifecycle_mode: "persistent",
      default_storage_mib: 512,
      default_idle_sleep_secs: 3600,
      allowed_model_ids: ["*"],
      default_model_id: "astra-6.3",
      aifm_skills_auto_sync: true,
    },
    updated_at: "2026-12-27T09:00:00Z",
    updated_by: "alice@example.com",
    is_default: false,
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
      {
        id: "claude-sonnet-4",
        display_name: "Claude Sonnet 4",
        provider: "Anthropic",
        capabilities: ["text", "tools"],
        context_window: 200_000,
        status: "preview",
        allowed_by_policy: false,
        is_default: false,
        model_source: "live_discovered",
        capabilities_declared: true,
        context_window_declared: true,
      },
    ],
    read_receipt: receipt(),
    ...overrides,
  };
}

function sampleWorkspace(id, state = "RUNNING", label = "WS Main") {
  return {
    schema_version: "aifm.persistent-workspace.v1",
    workspace_id: id,
    installation_id: "00000000-0000-4000-8000-000000000001",
    tenant_id: "00000000-0000-4000-8000-000000000002",
    owner_principal_id: "local:alice",
    owner_display_name: "Alice",
    label,
    state,
    generation: 1,
    runtime_kind: "kubernetes",
    image_digest: "sha256:abc",
    image_ref: "registry.local/ws:1",
    volume_name: "pvc-1",
    workload_name: "ws-1",
    ui_base_path: "/ui-proxy/workspaces/ws-1",
    resources: { cpu_millicores: 1000, memory_mib: 1024, storage_gib: 1, pids_limit: 256 },
    idle_sleep_secs: 3600,
    ttl_secs: 86400,
    storage_bytes_used: 1024,
    created_at: 1700000000,
    updated_at: 1700000000,
    last_active_at: 1700000000,
    expires_at: 1900000000,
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

// ============================================================================
// PoliciesAdminView tests (16 findings + AUI-3575 + AUI-3562 + AUI-3225)
// ============================================================================

test("AUI-3229 & AUI-3575: PoliciesAdminView never renders prefilled default form on initial read error or MySQL storage_capability_unavailable", async () => {
  const api = {
    context: adminContext(),
    enterpriseWorkspacePolicy: async () => {
      throw new HumanApiError(501, "storage_capability_unavailable", "SQLite required", "contact_operator");
    },
    enterpriseModels: async () => sampleModelsResponse(),
    listPersistentWorkspaces: async () => [],
  };
  const view = mountView("views/PoliciesAdminView", "PoliciesAdminView", { api, refreshSignal: 0 }, "fr");
  view.render();
  await view.settle();

  assert.equal(view.get("policy-form-card"), undefined, "form must NOT render when initial read failed");
  assert.ok(view.get("policy-load-error"), "error card must be rendered");
  assert.ok(view.get("policy-storage-unavailable-alert"), "MySQL storage unavailability alert must be rendered");
  assert.ok(view.get("policy-retry-btn"), "retry button must be present");
  assert.match(view.text, /SQLite/i);
  assert.doesNotMatch(view.text, /Paramètres globaux imposés/i);
});

test("AUI-3228 & AUI-3565 & AUI-3566: PoliciesAdminView distinguishes default unpublished policy vs saved policy and never claims retroactive application", async () => {
  const savedCalls = [];
  const api = {
    context: adminContext(),
    enterpriseWorkspacePolicy: async () =>
      samplePolicyResponse({
        is_default: true,
        updated_by: undefined,
        can_manage: true,
      }),
    enterpriseModels: async () => sampleModelsResponse(),
    listPersistentWorkspaces: async () => [],
    updateEnterpriseWorkspacePolicy: async (payload) => {
      savedCalls.push(payload);
      return {
        version: 1,
        tenant_id: "tenant-a",
        policy: payload,
        updated_at: "2026-12-27T11:00:00Z",
        updated_by: "alice@example.com",
        audit_event_id: "evt-save-1",
        audit_hash: "hash-1",
      };
    },
  };
  const view = mountView("views/PoliciesAdminView", "PoliciesAdminView", { api, refreshSignal: 0 }, "fr");
  view.render();
  await view.settle();

  // AUI-3566: default unpublished policy shows "Valeurs par défaut (jamais publiée) · Consulté"
  const metaText = textOf(view.get("policy-timestamp-meta"));
  assert.match(metaText, /Valeurs par défaut \(jamais publiée\)/);
  assert.match(metaText, /Consulté/);
  assert.doesNotMatch(metaText, /Dernière mise à jour/);

  // AUI-3565: honest title & scope note, save toast says "Politique d’entreprise enregistrée" (never "Appliquée")
  assert.match(textOf(view.get("policy-scope-note")), /nouveaux espaces/);
  const form = view.nodes.find((n) => n.tag === "form");
  await form.onSubmit({ preventDefault() {} });
  await view.settle();

  assert.equal(savedCalls.length, 1);
  assert.equal(view.toasts.success.length, 1);
  assert.match(view.toasts.success[0].title, /Politique d’entreprise enregistrée/);
  assert.doesNotMatch(view.toasts.success[0].description, /Appliquée/i);
  assert.match(view.toasts.success[0].description, /nouveaux espaces/);

  // After save, updated_by is set and is_default becomes false -> shows "Dernière mise à jour"
  const afterMetaText = textOf(view.get("policy-timestamp-meta"));
  assert.match(afterMetaText, /Dernière mise à jour/);
  assert.match(afterMetaText, /alice@example\.com/);

  // AUI-3228 read-only auditor check
  const roApi = {
    context: adminContext(["read_metadata"]),
    enterpriseWorkspacePolicy: async () => samplePolicyResponse({ can_manage: false }),
    enterpriseModels: async () => sampleModelsResponse(),
    listPersistentWorkspaces: async () => [],
  };
  const roView = mountView("views/PoliciesAdminView", "PoliciesAdminView", { api: roApi, refreshSignal: 0 }, "fr");
  roView.render();
  await roView.settle();
  assert.ok(roView.get("policies-readonly-banner"));
  assert.equal(roView.get("policy-save-btn"), undefined);
});

test("AUI-3230 & AUI-3236: PoliciesAdminView never fabricates a provider/model on catalog failure or empty catalog, and requires explicit choice for out-of-catalog default model", async () => {
  // Case 1: Catalog read fails -> shows error + retry, never fabricates "OVPT Cloud (C14)"
  let failModels = true;
  const api = {
    context: adminContext(),
    enterpriseWorkspacePolicy: async () =>
      samplePolicyResponse({
        policy: {
          ...samplePolicyResponse().policy,
          default_model_id: "legacy-custom-7b",
          allowed_model_ids: ["legacy-custom-7b", "other-missing-model"],
        },
      }),
    enterpriseModels: async () => {
      if (failModels) throw new Error("C14 unreachable");
      return sampleModelsResponse();
    },
    listPersistentWorkspaces: async () => [],
    updateEnterpriseWorkspacePolicy: async (payload) => ({
      version: 1,
      tenant_id: "tenant-a",
      policy: payload,
      updated_at: "2026-12-27T11:00:00Z",
      updated_by: "alice@example.com",
      audit_event_id: "evt-2",
      audit_hash: "h2",
    }),
  };

  const view = mountView("views/PoliciesAdminView", "PoliciesAdminView", { api, refreshSignal: 0 }, "fr");
  view.render();
  await view.settle();

  assert.ok(view.get("policy-models-error"), "catalog error must be visible");
  assert.ok(view.get("policy-models-retry-btn"), "catalog retry button must be visible");
  assert.doesNotMatch(view.text, /OVPT Cloud \(C14\)/, "must never fabricate provider");
  const selectNode = view.get("policy-default-model-select");
  assert.notEqual(selectNode.placeholder, "Astra 6.3", "placeholder must never be hardcoded Astra 6.3");
  assert.ok(selectNode.options.some((o) => o.value === "legacy-custom-7b" && /catalogue indisponible/i.test(o.label)));
  // Restricted section must STILL be rendered when catalog failed!
  assert.ok(view.get("policy-restricted-models-section"));

  // Case 2: Retry succeeds with catalog that does NOT contain "legacy-custom-7b"
  failModels = false;
  view.get("policy-models-retry-btn").onClick();
  await view.settle();

  assert.equal(view.get("policy-models-error"), undefined);
  assert.ok(view.get("policy-default-model-missing"), "out-of-catalog default model warning must be shown");
  const reloadedSelect = view.get("policy-default-model-select");
  assert.ok(reloadedSelect.options.some((o) => o.value === "legacy-custom-7b" && /Hors catalogue actuel/.test(o.label)));

  // Trying to save without either picking a catalog model or checking explicit confirmation is blocked
  const form = view.nodes.find((n) => n.tag === "form");
  await form.onSubmit({ preventDefault() {} });
  await view.settle();
  assert.ok(view.get("policy-save-error"), "must require explicit choice before keeping out-of-catalog default");

  // Checking explicit confirmation allows saving
  view.get("policy-confirm-missing-default").onChange({ target: { checked: true } });
  view.render();
  await view.nodes.find((n) => n.tag === "form").onSubmit({ preventDefault() {} });
  await view.settle();
  assert.equal(view.get("policy-save-error"), undefined);
  assert.equal(view.toasts.success.length, 1);
});

test("AUI-3231, AUI-3232, AUI-3225, AUI-3237, AUI-3238 & AUI-3562: Workspaces list resilience, honest sync outcomes, per-workspace concurrency, translated states, and capability gate", async () => {
  const ws1 = "11111111-1111-4111-8111-111111111111";
  const ws2 = "22222222-2222-4222-8222-222222222222";
  const wsListDeferred = deferred();
  const sync1Deferred = deferred();
  const sync2Deferred = deferred();
  let wsAttempt = 0;

  // First verify AUI-3562: approve_egress alone grants can_manage=true on policy, but MUST NOT allow Force AIFM Sync
  const egressOnlyApi = {
    context: adminContext(["approve_egress"]),
    enterpriseWorkspacePolicy: async () => samplePolicyResponse({ can_manage: true, can_sync_skills: false }),
    enterpriseModels: async () => sampleModelsResponse(),
    listPersistentWorkspaces: async () => [sampleWorkspace(ws1, "RUNNING", "Space Alpha")],
    syncPersistentWorkspaceSkills: async () => {
      throw new Error("should not be called");
    },
  };
  const egressView = mountView("views/PoliciesAdminView", "PoliciesAdminView", { api: egressOnlyApi, refreshSignal: 0 }, "fr");
  egressView.render();
  await egressView.settle();
  assert.equal(egressView.get(`policy-sync-skills-btn-${ws1}`).disabled, true, "approve_egress alone must NOT enable force sync");
  assert.ok(egressView.get("policy-sync-capability-notice"));

  // Now verify full workspace lifecycle + loading/error/empty/stale + sync outcomes + per-workspace loading
  const api = {
    context: adminContext(["stop_session"]),
    enterpriseWorkspacePolicy: async () =>
      samplePolicyResponse({
        can_sync_skills: true,
        policy: { ...samplePolicyResponse().policy, aifm_skills_auto_sync: false },
      }),
    enterpriseModels: async () => sampleModelsResponse(),
    listPersistentWorkspaces: async () => {
      wsAttempt += 1;
      if (wsAttempt === 1) return wsListDeferred.promise;
      if (wsAttempt === 2) throw new Error("workspaces backend error");
      return [
        sampleWorkspace(ws1, "RUNNING", "Alpha"),
        sampleWorkspace(ws2, "PAUSED", "Beta"),
        sampleWorkspace("33333333-3333-4333-8333-333333333333", "PROVISIONING", "Gamma"),
        sampleWorkspace("44444444-4444-4444-8444-444444444444", "STOPPED", "Delta"),
        sampleWorkspace("55555555-5555-4555-8555-555555555555", "KILLED", "Epsilon"),
        sampleWorkspace("66666666-6666-4666-8666-666666666666", "ERROR", "Zeta"),
      ];
    },
    syncPersistentWorkspaceSkills: async (id) => (id === ws1 ? sync1Deferred.promise : sync2Deferred.promise),
  };

  const view = mountView("views/PoliciesAdminView", "PoliciesAdminView", { api, refreshSignal: 0 }, "fr");
  view.render();
  await setImmediate();
  view.render();

  // AUI-3231: While loading, shows skeleton, NEVER empty message
  assert.ok(view.get("policy-workspaces-loading"));
  assert.equal(view.get("policy-workspaces-empty"), undefined);

  // Reject first load -> shows error state, NEVER empty message
  wsListDeferred.reject(new Error("initial ws failure"));
  await view.settle();
  assert.ok(view.get("policy-workspaces-error"));
  assert.equal(view.get("policy-workspaces-empty"), undefined);

  // Retry (attempt 2 fails too), then attempt 3 succeeds
  view.get("policy-workspaces-error-retry-btn").onClick();
  await view.settle();
  assert.ok(view.get("policy-workspaces-error"));

  view.get("policy-workspaces-error-retry-btn").onClick();
  await view.settle();
  assert.equal(view.get("policy-workspaces-error"), undefined);

  // AUI-3232: autoSyncSkills option shown separately, and NO row says "Synchronisé automatiquement"
  assert.match(textOf(view.get("policy-autosync-option-badge")), /désactivée/);
  assert.doesNotMatch(view.text, /Synchronisé automatiquement/i);
  assert.match(textOf(view.get(`policy-sync-status-${ws1}`)), /Aucune synchronisation observée/);

  // AUI-3238: All 6 workspace states localized cleanly in FR and EN
  assert.equal(textOf(view.get(`policy-ws-state-${ws1}`)), "Actif");
  assert.equal(textOf(view.get(`policy-ws-state-${ws2}`)), "En veille");
  assert.equal(textOf(view.get("policy-ws-state-33333333-3333-4333-8333-333333333333")), "Démarrage…");
  assert.equal(textOf(view.get("policy-ws-state-44444444-4444-4444-8444-444444444444")), "Arrêté");
  assert.equal(textOf(view.get("policy-ws-state-55555555-5555-4555-8555-555555555555")), "Fermé");
  assert.equal(textOf(view.get("policy-ws-state-66666666-6666-4666-8666-666666666666")), "À vérifier");

  view.setLocale("en");
  assert.equal(textOf(view.get(`policy-ws-state-${ws1}`)), "Active");
  assert.equal(textOf(view.get(`policy-ws-state-${ws2}`)), "Sleeping");
  assert.equal(textOf(view.get("policy-ws-state-33333333-3333-4333-8333-333333333333")), "Starting…");
  assert.equal(textOf(view.get("policy-ws-state-44444444-4444-4444-8444-444444444444")), "Stopped");
  assert.equal(textOf(view.get("policy-ws-state-55555555-5555-4555-8555-555555555555")), "Closed");
  assert.equal(textOf(view.get("policy-ws-state-66666666-6666-4666-8666-666666666666")), "Needs attention");
  view.setLocale("fr");

  // AUI-3237 & AUI-3225: Trigger sync on ws1 AND ws2 concurrently; each tracks its own pending state & honest status
  view.get(`policy-sync-skills-btn-${ws1}`).onClick();
  view.get(`policy-sync-skills-btn-${ws2}`).onClick();
  view.render();
  assert.equal(view.get(`policy-sync-skills-btn-${ws1}`).loading, true);
  assert.equal(view.get(`policy-sync-skills-btn-${ws2}`).loading, true);

  sync1Deferred.resolve({
    schema_version: "aifm.persistent-workspace.v1",
    workspace_id: ws1,
    status: "scheduled_for_running_workspace",
    aifm_skills_url: "https://aifm.local/skills",
    synced_at: "2026-12-27T11:30:00Z",
    audit_seq: 10,
    audit_hash: "h10",
  });
  sync2Deferred.resolve({
    schema_version: "aifm.persistent-workspace.v1",
    workspace_id: ws2,
    status: "queued_for_next_start",
    aifm_skills_url: "https://aifm.local/skills",
    synced_at: "2026-12-27T11:31:00Z",
    audit_seq: 11,
    audit_hash: "h11",
  });
  await view.settle();

  assert.match(textOf(view.get(`policy-sync-status-${ws1}`)), /Demande planifiée/);
  assert.match(textOf(view.get(`policy-sync-status-${ws2}`)), /En file d’attente/);
  assert.equal(view.toasts.success.length, 2);
  assert.match(view.toasts.success[0].title, /planifiée/);
  assert.match(view.toasts.success[1].title, /file d’attente/);
});

test("AUI-3233, AUI-3234, AUI-3235, AUI-3567: Draft survives locale change, locks during save, preserves custom idle timeout & exact 300 MiB storage", async () => {
  let policyFetchCount = 0;
  const saveDeferred = deferred();
  const api = {
    context: adminContext(),
    enterpriseWorkspacePolicy: async () => {
      policyFetchCount += 1;
      return samplePolicyResponse({
        policy: {
          ...samplePolicyResponse().policy,
          default_storage_mib: 300,
          default_idle_sleep_secs: 2400, // outside the 5 presets!
        },
      });
    },
    enterpriseModels: async () => sampleModelsResponse(),
    listPersistentWorkspaces: async () => [],
    updateEnterpriseWorkspacePolicy: async () => saveDeferred.promise,
  };

  const view = mountView("views/PoliciesAdminView", "PoliciesAdminView", { api, refreshSignal: 0 }, "fr");
  view.render();
  await view.settle();
  assert.equal(policyFetchCount, 1);

  // AUI-3235: 2400s custom option is included dynamically
  const idleSelect = view.get("policy-idle-sleep-select");
  assert.equal(idleSelect.value, "2400");
  assert.ok(idleSelect.options.some((o) => o.value === "2400" && /40 minutes/.test(o.label)));

  // AUI-3567: exact integer storage input accepts 300 MiB and custom 317 MiB
  const numInput = view.get("policy-storage-number-input");
  assert.equal(numInput.value, "300");
  numInput.onChange({ target: { value: "317" } });
  view.render();
  assert.equal(view.get("policy-storage-number-input").value, "317");
  assert.equal(view.get("policy-storage-slider").value, 317);
  assert.ok(view.get("policy-dirty-badge"), "draft must be marked dirty");

  // AUI-3233: Switching locale MUST NOT re-fetch policy or clobber local draft!
  view.setLocale("en");
  await view.settle();
  assert.equal(policyFetchCount, 1, "locale switch must NOT re-fetch policy");
  assert.equal(view.get("policy-storage-slider").value, 317, "locale switch must NOT overwrite dirty draft");

  // Manual refresh while dirty opens discard confirmation dialog
  view.get("policies-refresh-btn").onClick();
  view.render();
  assert.equal(view.get("policy-discard-confirm").open, true);
  view.get("policy-discard-confirm").onClose();
  view.render();
  assert.equal(view.get("policy-discard-confirm").open, false);

  // AUI-3234: While saving, all form controls are locked (disabled=true)
  const submitPromise = view.nodes.find((n) => n.tag === "form").onSubmit({ preventDefault() {} });
  view.render();
  assert.equal(view.get("policy-storage-slider").disabled, true);
  assert.equal(view.get("policy-storage-number-input").disabled, true);
  assert.equal(view.get("policy-idle-sleep-select").disabled, true);
  assert.equal(view.get("policy-default-model-select").disabled, true);
  assert.equal(view.get("policy-save-btn").loading, true);

  saveDeferred.resolve({
    version: 1,
    tenant_id: "tenant-a",
    policy: {
      ...samplePolicyResponse().policy,
      default_storage_mib: 317,
      default_idle_sleep_secs: 2400,
    },
    updated_at: "2026-12-27T11:45:00Z",
    updated_by: "alice@example.com",
    audit_event_id: "evt-317",
    audit_hash: "h317",
  });
  await submitPromise;
  await view.settle();
  assert.equal(view.get("policy-storage-slider").disabled, false);
  assert.equal(view.get("policy-dirty-badge"), undefined);
});

test("AUI-3568, AUI-3569 & AUI-3578: Case-insensitive model selection, 64-model cap counter, and removing out-of-catalog allowed models", async () => {
  // Build 66 discovered models to test exact 64 vs 65 boundary
  const manyModels = Array.from({ length: 66 }, (_, i) => ({
    id: `model-${String(i + 1).padStart(2, "0")}`,
    display_name: `Model ${i + 1}`,
    provider: "OVPT C14",
    capabilities: ["text"],
    context_window: 128_000,
    status: "active",
    allowed_by_policy: true,
    is_default: i === 0,
  }));
  // Pre-populate 63 allowed models (including uppercase variant of model-01 default + 1 out-of-catalog model)
  const initialAllowed = [
    "MODEL-01", // AUI-3569: uppercase variant of model-01!
    "retired-model-x", // AUI-3578: absent from catalog
    ...manyModels.slice(1, 62).map((m) => m.id), // 61 more => total 63
  ];

  const api = {
    context: adminContext(),
    enterpriseWorkspacePolicy: async () =>
      samplePolicyResponse({
        policy: {
          ...samplePolicyResponse().policy,
          default_model_id: "MODEL-01",
          allowed_model_ids: initialAllowed,
        },
      }),
    enterpriseModels: async () =>
      sampleModelsResponse({
        default_model_id: "MODEL-01",
        policy_allowed_model_ids: initialAllowed,
        models: manyModels,
      }),
    listPersistentWorkspaces: async () => [],
  };

  const view = mountView("views/PoliciesAdminView", "PoliciesAdminView", { api, refreshSignal: 0 }, "fr");
  view.render();
  await view.settle();

  // AUI-3569: MODEL-01 matches catalog model-01 case-insensitively (checked & locked as default)
  const defaultCheckbox = view.get("policy-model-checkbox-model-01");
  assert.equal(defaultCheckbox.checked, true);
  assert.equal(defaultCheckbox.disabled, true);

  // AUI-3568: Counter shows 63 / 64
  assert.match(textOf(view.get("policy-allowed-models-count")), /63 \/ 64/);

  // Selecting 64th model succeeds
  view.get("policy-model-checkbox-model-63").onChange();
  view.render();
  assert.match(textOf(view.get("policy-allowed-models-count")), /64 \/ 64/);
  assert.ok(view.get("policy-allowed-models-limit-notice"));
  // 65th model checkbox must now be disabled!
  assert.equal(view.get("policy-model-checkbox-model-64").disabled, true);

  // AUI-3578: Out-of-catalog model "retired-model-x" is listed with a dedicated Remove button
  assert.ok(view.get("policy-missing-allowed-models"));
  assert.ok(view.get("policy-remove-missing-model-retired-model-x"));
  view.get("policy-remove-missing-model-retired-model-x").onClick();
  view.render();

  assert.equal(view.get("policy-missing-model-retired-model-x"), undefined);
  assert.match(textOf(view.get("policy-allowed-models-count")), /63 \/ 64/);
  assert.equal(view.get("policy-model-checkbox-model-64").disabled, false);
});

// ============================================================================
// ProvidersAdminView tests (18 findings + AUI-3575)
// ============================================================================

test("AUI-3239, AUI-3240, AUI-3241, AUI-3570, AUI-3571, AUI-3572 & AUI-3573: Model provenance, fallback vs live vs mixed, status vs policy, undeclared capabilities/context, truncation, and Configured badge", async () => {
  const api = {
    context: adminContext(),
    enterpriseProviders: async () =>
      sampleProvidersResponse([
        sampleProvider("ovpt-c14-relay", { health: "healthy" }),
        sampleProvider("disabled-p", { display_name: "Disabled P", enabled: false, health: "disabled" }),
      ]),
    enterpriseModels: async () =>
      sampleModelsResponse({
        source: "c14_gateway_live",
        mixed_with_builtin: true,
        truncated: true,
        discovery_limit: 128,
        total_discovered: 145,
        models: [
          {
            id: "live-preview-1",
            display_name: "Live Preview",
            provider: "C14",
            capabilities: ["text", "tools"],
            context_window: 200_000,
            status: "preview",
            allowed_by_policy: true,
            is_default: false,
            model_source: "live_discovered",
            capabilities_declared: false,
            context_window_declared: false,
          },
          {
            id: "astra-6.3",
            display_name: "Astra 6.3",
            provider: "OVPT Builtin",
            capabilities: ["text"],
            context_window: 128_000,
            status: "deprecated",
            allowed_by_policy: false,
            is_default: true,
            model_source: "builtin_sovereign",
            capabilities_declared: true,
            context_window_declared: true,
          },
        ],
      }),
  };

  const view = mountView("views/ProvidersAdminView", "ProvidersAdminView", { api, refreshSignal: 0 }, "fr");
  view.render();
  await view.settle();

  // AUI-3241: Title is "Catalogue des modèles" (not "Modèles actifs") and displays distinct status vs policy
  assert.match(view.text, /Catalogue des modèles/);
  assert.equal(textOf(view.get("model-status-live-preview-1")), "Préversion");
  assert.equal(textOf(view.get("model-policy-live-preview-1")), "Autorisé par politique");
  assert.equal(textOf(view.get("model-status-astra-6.3")), "Déprécié");
  assert.equal(textOf(view.get("model-policy-astra-6.3")), "Restreint par politique");

  // AUI-3571: Per-model provenance & mixed catalog warning
  assert.ok(view.get("models-mixed-catalog-notice"));
  assert.equal(textOf(view.get("model-source-live-preview-1")), "Découvert en direct");
  assert.equal(textOf(view.get("model-source-astra-6.3")), "Catalogue intégré");

  // AUI-3572: Undeclared context & capabilities explicitly flagged instead of assumed facts
  assert.match(textOf(view.get("model-context-live-preview-1")), /non déclaré/i);
  assert.match(textOf(view.get("model-caps-undeclared-live-preview-1")), /non déclarées par la source/i);

  // AUI-3573: Truncation alert mentions 128 limit & 145 total
  assert.match(textOf(view.get("models-truncated-alert")), /128/);
  assert.match(textOf(view.get("models-truncated-alert")), /145/);

  // AUI-3570: health === "healthy" displays "Configuré", NEVER "Opérationnel"
  assert.equal(textOf(view.get("provider-health-ovpt-c14-relay")), "Configuré");
  assert.doesNotMatch(view.text, /Opérationnel/);

  // AUI-3240: Fallback source is NEVER presented as "vérifié / dynamique"
  const fallbackApi = {
    context: adminContext(),
    enterpriseProviders: async () => sampleProvidersResponse([]),
    enterpriseModels: async () =>
      sampleModelsResponse({
        source: "sovereign_catalog_fallback",
        mixed_with_builtin: false,
        models: [],
      }),
  };
  const fallbackView = mountView("views/ProvidersAdminView", "ProvidersAdminView", { api: fallbackApi, refreshSignal: 0 }, "fr");
  fallbackView.render();
  await fallbackView.settle();
  const srcLabel = textOf(fallbackView.get("models-source-badge"));
  assert.match(srcLabel, /Repli catalogue intégré/);
  assert.doesNotMatch(srcLabel, /vérifié|dynamique/i);
  // AUI-3242: Empty states have explicit explanations
  assert.ok(fallbackView.get("models-empty-state"));
  assert.ok(fallbackView.get("providers-empty-state"));

  // Unknown source explicitly labeled as unknown
  const { describeCatalogSource } = fallbackView.exports;
  assert.match(describeCatalogSource("custom_unknown_src", false, "fr").label, /Source inconnue/);
  assert.match(describeCatalogSource("custom_unknown_src", false, "en").label, /Unknown source/);
});

test("AUI-3242, AUI-3243 & AUI-3575: ProvidersAdminView separates provider/model errors, handles MySQL storage_capability_unavailable, and flags stale data on refresh failure", async () => {
  let failProviders = false;
  let failModels = true;
  const api = {
    context: adminContext(),
    enterpriseProviders: async () => {
      if (failProviders) throw new Error("providers timeout");
      return sampleProvidersResponse();
    },
    enterpriseModels: async () => {
      if (failModels) {
        throw new HumanApiError(501, "storage_capability_unavailable", "MySQL unsupported", "contact_operator");
      }
      return sampleModelsResponse();
    },
  };

  const view = mountView("views/ProvidersAdminView", "ProvidersAdminView", { api, refreshSignal: 0 }, "fr");
  view.render();
  await view.settle();

  // Models failed while providers succeeded -> only models card shows error with MySQL/SQLite explanation
  assert.ok(view.get("models-error-state"));
  assert.match(textOf(view.get("models-error-state")), /SQLite/);
  assert.equal(view.get("providers-error-state"), undefined);
  assert.ok(view.get("provider-row-ovpt-c14-relay"));

  // Refresh fails for providers -> retains list WITH explicit stale banner + timestamp (AUI-3243)
  failProviders = true;
  view.get("providers-retry-btn").onClick();
  await view.settle();
  assert.ok(view.get("providers-stale-banner"));
  assert.ok(view.get("provider-row-ovpt-c14-relay"));

  // MySQL storage_capability_unavailable on providers clears data & hides Add button (AUI-3575)
  const mysqlApi = {
    context: adminContext(),
    enterpriseProviders: async () => {
      throw new HumanApiError(501, "storage_capability_unavailable", "MySQL unsupported", "contact_operator");
    },
    enterpriseModels: async () => {
      throw new HumanApiError(501, "storage_capability_unavailable", "MySQL unsupported", "contact_operator");
    },
  };
  const mysqlView = mountView("views/ProvidersAdminView", "ProvidersAdminView", { api: mysqlApi, refreshSignal: 0 }, "fr");
  mysqlView.render();
  await mysqlView.settle();
  assert.ok(mysqlView.get("providers-storage-unavailable-alert"));
  assert.equal(mysqlView.get("providers-add-btn"), undefined);
});

test("AUI-3244 & AUI-3245: Disabling a provider requires named org-wide confirmation (cancellable with zero PATCH) and exposes visible pending state blocking concurrent controls", async () => {
  const patchCalls = [];
  const patchDeferred = deferred();
  const api = {
    context: adminContext(),
    enterpriseProviders: async () =>
      sampleProvidersResponse([
        sampleProvider("prov-a", { display_name: "GPU Cluster A", enabled: true }),
        sampleProvider("prov-b", { display_name: "GPU Cluster B", enabled: false, health: "disabled" }),
      ]),
    enterpriseModels: async () => sampleModelsResponse(),
    patchEnterpriseProvider: async (id, body) => {
      patchCalls.push({ id, body });
      return patchDeferred.promise;
    },
  };

  const view = mountView("views/ProvidersAdminView", "ProvidersAdminView", { api, refreshSignal: 0 }, "fr");
  view.render();
  await view.settle();

  // Locate toggle switch for prov-a
  const switches = view.nodes.filter((n) => n.tag === "ToggleSwitch");
  const provASwitch = switches.find((s) => String(s["aria-label"]).includes("GPU Cluster A"));
  assert.ok(provASwitch);
  assert.match(provASwitch["aria-label"], /portée organisation/);

  // Clicking disable opens ConfirmDialog naming the provider and sends ZERO PATCH yet
  provASwitch.onCheckedChange(false);
  view.render();
  const confirmDialog = view.get("provider-disable-confirm");
  assert.equal(confirmDialog.open, true);
  assert.match(confirmDialog.title, /GPU Cluster A/);
  assert.match(confirmDialog.body, /toute l’organisation/);
  assert.equal(patchCalls.length, 0);

  // Cancelling closes dialog with ZERO PATCH
  confirmDialog.onClose();
  view.render();
  assert.equal(view.get("provider-disable-confirm").open, false);
  assert.equal(patchCalls.length, 0);

  // Confirming starts PATCH and exposes visible toggling state blocking all concurrent controls (AUI-3245)
  provASwitch.onCheckedChange(false);
  view.render();
  view.get("provider-disable-confirm").onConfirm();
  view.render();
  assert.equal(patchCalls.length, 1);
  assert.deepEqual(patchCalls[0], { id: "prov-a", body: { enabled: false } });
  assert.ok(view.get("provider-toggling-prov-a"), "visible updating indicator must be shown");
  assert.equal(view.get("providers-add-btn").disabled, true);
  assert.equal(view.get("provider-edit-prov-b").disabled, true);
  const allSwitchesBusy = view.nodes.filter((n) => n.tag === "ToggleSwitch");
  assert.ok(allSwitchesBusy.every((s) => s.disabled === true));

  patchDeferred.resolve({
    version: 1,
    provider: sampleProvider("prov-a", { display_name: "GPU Cluster A", enabled: false, health: "disabled" }),
    audit_event_id: "evt-patch-1",
    audit_hash: "hp1",
  });
  await view.settle();
  assert.equal(view.get("provider-toggling-prov-a"), undefined);
  assert.equal(view.get("providers-add-btn").disabled, false);
});

test("AUI-3246, AUI-3247, AUI-3248, AUI-3574 & AUI-3249: Editor Dialog busy lock, shared validProviderId, 128 UTF-8 bytes name limit, per-field aria errors + focus, and EN placeholders", async () => {
  const createDeferred = deferred();
  const api = {
    context: adminContext(),
    enterpriseProviders: async () => sampleProvidersResponse(),
    enterpriseModels: async () => sampleModelsResponse(),
    createEnterpriseProvider: async () => createDeferred.promise,
  };

  const view = mountView("views/ProvidersAdminView", "ProvidersAdminView", { api, refreshSignal: 0 }, "en");
  view.render();
  await view.settle();

  view.get("providers-add-btn").onClick();
  view.render();

  // AUI-3249: EN placeholders are properly localized (no French leak)
  assert.equal(view.get("provider-id-input").placeholder, "e.g. internal-vllm");
  assert.equal(view.get("provider-name-input").placeholder, "e.g. Internal GPU inference");
  assert.equal(view.get("provider-placement-select").placeholder, "Sovereign C14");

  // AUI-3247: consecutive dots "bad..id" rejected via shared validProviderId; underscore "good_id_1" accepted
  const { validateProviderFormFields, utf8ByteLength } = view.exports;
  assert.ok(
    validateProviderFormFields(
      { id: "bad..id", name: "Valid", endpoint: "https://api.example.com", secretRef: "", writeOnlyKey: "" },
      { editing: false, locale: "en" },
    ).errors.id,
  );
  assert.equal(
    validateProviderFormFields(
      { id: "good_id_1", name: "Valid", endpoint: "https://api.example.com", secretRef: "", writeOnlyKey: "" },
      { editing: false, locale: "en" },
    ).errors.id,
    undefined,
  );

  // AUI-3574: 127, 128, 129 UTF-8 byte boundary (with multibyte 'é' = 2 bytes)
  const name127 = "a".repeat(125) + "é"; // 125 + 2 = 127 bytes
  const name128 = "a".repeat(126) + "é"; // 126 + 2 = 128 bytes
  const name129 = "a".repeat(127) + "é"; // 127 + 2 = 129 bytes
  assert.equal(utf8ByteLength(name127), 127);
  assert.equal(utf8ByteLength(name128), 128);
  assert.equal(utf8ByteLength(name129), 129);
  assert.equal(
    validateProviderFormFields(
      { id: "valid-id", name: name128, endpoint: "https://api.example.com", secretRef: "", writeOnlyKey: "" },
      { editing: false, locale: "fr" },
    ).errors.name,
    undefined,
  );
  assert.ok(
    validateProviderFormFields(
      { id: "valid-id", name: name129, endpoint: "https://api.example.com", secretRef: "", writeOnlyKey: "" },
      { editing: false, locale: "fr" },
    ).errors.name,
  );

  // AUI-3248: Submitting invalid fields attaches aria-invalid + aria-describedby and focuses first invalid field
  view.get("provider-id-input").onChange({ target: { value: "bad..id" } });
  view.get("provider-name-input").onChange({ target: { value: name129 } });
  view.get("provider-endpoint-input").onChange({ target: { value: "http://remote.example.com" } });
  view.render();

  await view.get("provider-editor-form").onSubmit({ preventDefault() {} });
  view.render();

  assert.equal(view.get("provider-id-input")["aria-invalid"], true);
  assert.match(view.get("provider-id-input")["aria-describedby"], /provider-id-error/);
  assert.equal(view.get("provider-name-input")["aria-invalid"], true);
  assert.match(view.get("provider-name-input")["aria-describedby"], /provider-name-error/);
  assert.equal(view.get("provider-endpoint-input")["aria-invalid"], true);
  assert.equal(view.focusedTracker.lastFocusedId, "provider-id-input", "must focus first invalid field");

  // Fix fields and submit -> Dialog receives busy={true} during in-flight save (AUI-3246)
  view.get("provider-id-input").onChange({ target: { value: "good_vllm_1" } });
  view.get("provider-name-input").onChange({ target: { value: "Internal vLLM" } });
  view.get("provider-endpoint-input").onChange({ target: { value: "https://vllm.internal:8443" } });
  view.render();

  const savePromise = view.get("provider-editor-form").onSubmit({ preventDefault() {} });
  view.render();

  const dialogWhileSaving = view.get("provider-editor-dialog");
  assert.equal(dialogWhileSaving.open, true);
  assert.equal(dialogWhileSaving.busy, true, "NativeDialog MUST receive busy={saving}");
  // Attempting onClose while saving is ignored cleanly
  dialogWhileSaving.onClose();
  view.render();
  assert.equal(view.get("provider-editor-dialog").open, true);

  // On rejection, dialog stays open with error visible and busy=false so user can close or retry
  createDeferred.reject(new Error("conflict on provider id"));
  await savePromise;
  await view.settle();

  assert.equal(view.get("provider-editor-dialog").open, true);
  assert.equal(view.get("provider-editor-dialog").busy, false);
  assert.ok(view.get("provider-form-error"));
});

test("AUI-3250: Provider editor synchronizes navigable URL state (?edit=<id> / ?create=1), supports Back/Forward and deep link, and confirms abandoning dirty edits", async () => {
  const browser = makeFakeBrowser("/providers?edit=ovpt-c14-relay&lang=fr");
  try {
    const api = {
      context: adminContext(),
      enterpriseProviders: async () =>
        sampleProvidersResponse([sampleProvider("ovpt-c14-relay", { display_name: "OVPT C14 Relay" })]),
      enterpriseModels: async () => sampleModelsResponse(),
    };

    const view = mountView("views/ProvidersAdminView", "ProvidersAdminView", { api, refreshSignal: 0 }, "fr");
    view.render();
    await view.settle();

    // Deep link opens edit dialog automatically with zero form values in URL
    assert.equal(view.get("provider-editor-dialog").open, true);
    assert.equal(view.get("provider-id-input").value, "ovpt-c14-relay");
    assert.equal(browser.location.search, "?edit=ovpt-c14-relay&lang=fr");

    // Clean close clears ?edit= while preserving ?lang=fr
    view.get("provider-cancel-btn").onClick();
    view.render();
    assert.equal(view.get("provider-editor-dialog").open, false);
    assert.equal(browser.location.search, "?lang=fr");

    // Clicking Edit pushes ?edit=ovpt-c14-relay onto browser history
    view.get("provider-edit-ovpt-c14-relay").onClick();
    view.render();
    assert.equal(view.get("provider-editor-dialog").open, true);
    assert.match(browser.location.search, /edit=ovpt-c14-relay/);
    assert.match(browser.location.search, /lang=fr/);

    // Modifying a field and hitting Browser Back opens discard confirmation without losing edits if cancelled
    view.get("provider-name-input").onChange({ target: { value: "Modified Name" } });
    view.render();

    browser.history.back();
    view.render();
    assert.equal(view.get("provider-discard-confirm").open, true);
    assert.equal(view.get("provider-editor-dialog").open, false, "editor closes cleanly before ConfirmDialog to prevent native desync");

    // Cancelling discard restores editor with modified draft intact and restores URL!
    view.get("provider-discard-confirm").onClose();
    view.render();
    assert.equal(view.get("provider-discard-confirm").open, false);
    assert.equal(view.get("provider-editor-dialog").open, true);
    assert.equal(view.get("provider-name-input").value, "Modified Name");
    assert.match(browser.location.search, /edit=ovpt-c14-relay/);

    // Hitting Back again and confirming discard closes editor cleanly
    browser.history.back();
    view.render();
    view.get("provider-discard-confirm").onConfirm();
    view.render();
    assert.equal(view.get("provider-discard-confirm").open, false);
    assert.equal(view.get("provider-editor-dialog").open, false);
    view.close();
  } finally {
    browser.restore();
  }
});
