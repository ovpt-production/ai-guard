import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { catalogue, context, principal, resource, secondUuid, uuid } from "./human-fixtures.mjs";
import { createTestI18n } from "./i18n-test-helper.mjs";

const thirdUuid = "33333333-3333-4333-8333-333333333333";
const opUuidA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const opUuidB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const opUuidMissing = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const dwsUuidA = "dddddddd-1111-4111-8111-111111111111";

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
      textOf(node.props.subtitle),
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
    collectNodes(node.props.subtitle, out);
    collectNodes(node.props.action, out);
    collectNodes(node.props.footer, out);
  }
  return out;
}

const I18N_FR = {
  sessionsTitle: "Sessions & Workers",
  sessionsSub: "Lancez une session isolée, envoyez une consigne en direct ou déclenchez un arrêt d’urgence immédiat.",
  newSession: "Nouvelle session IA",
  stepTarget: "1. Cible",
  stepPrepare: "2. Préparation",
  stepLaunch: "3. Lancement",
  chooseTarget: "Cible autorisée",
  selectTargetPlaceholder: "Choisissez une cible…",
  advancedManualTarget: "Options avancées (référence manuelle / reprise)",
  targetUuidPlaceholder: "Identifiant de la cible",
  revisionPlaceholder: "Rév.",
  revisionLabel: "Révision",
  prepareLaunch: "Préparer le lancement",
  confirmLaunch: "Confirmer et lancer",
  conversationChannel: "Canal de consignes",
  deliveryNotExecuted: "Livraison protocolaire distincte de l’exécution observée.",
  noSessionsTitle: "Aucune session active",
  noSessionsDesc: "Lancez une session isolée ou préparez une cible autorisée pour démarrer.",
  inspect: "Inspecter",
  refresh: "Actualiser",
  status: "Statut",
  date: "Date",
  workers: "Workers",
  decisionReasonLabel: "Motif (optionnel)",
  confirmStopTitle: "Déclencher l’arrêt d’urgence de cette session ?",
  confirmStopBody: "Irréversible.",
  emergencyStopAction: "Arrêt d’urgence",
  stopSent: "Arrêt d’urgence enregistré dans l’audit durable.",
  newPersistentSession: "Nouvelle session isolée",
  persistentSessionsTitle: "Sessions isolées",
  loading: "Chargement…",
  unavailable: "Indisponible",
};

const I18N_EN = {
  sessionsTitle: "Sessions & Workers",
  sessionsSub: "Launch an isolated session, send a live instruction, or trigger an immediate emergency stop.",
  newSession: "New AI session",
  stepTarget: "1. Target",
  stepPrepare: "2. Prepare",
  stepLaunch: "3. Launch",
  chooseTarget: "Authorized target",
  selectTargetPlaceholder: "Select a target…",
  advancedManualTarget: "Advanced options (manual reference / resume)",
  targetUuidPlaceholder: "Target identifier",
  revisionPlaceholder: "Rev.",
  revisionLabel: "Revision",
  prepareLaunch: "Prepare launch",
  confirmLaunch: "Confirm and launch",
  conversationChannel: "Instruction channel",
  deliveryNotExecuted: "Protocol delivery is distinct from observed execution.",
  noSessionsTitle: "No active sessions",
  noSessionsDesc: "Launch an isolated session or prepare an authorized target to get started.",
  inspect: "Inspect",
  refresh: "Refresh",
  status: "Status",
  date: "Date",
  workers: "Workers",
  decisionReasonLabel: "Reason (optional)",
  confirmStopTitle: "Trigger emergency stop for this session?",
  confirmStopBody: "Cannot be undone.",
  emergencyStopAction: "Emergency stop",
  stopSent: "Emergency stop committed to durable audit.",
  newPersistentSession: "New isolated session",
  persistentSessionsTitle: "Isolated sessions",
  loading: "Loading…",
  unavailable: "Unavailable",
};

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

  async function settle(times = 2) {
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
        // ignore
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

function makePersistentSession(session_id, extra = {}) {
  return {
    schema_version: "ai-guard.persistent-session.v1",
    session_id,
    tenant_id: "tenant-t4",
    owner_principal_id: "local:inst:alice",
    mission_id: null,
    image_ref: "ghcr.io/ovpt/codex:latest",
    container_name: `ctr-${session_id.slice(0, 6)}`,
    workspace_volume: `vol-${session_id.slice(0, 6)}`,
    state: "running",
    hardening: {
      user_uid: 1000,
      user_gid: 1000,
      read_only_root_fs: true,
      cap_drop_all: true,
      no_new_privileges: true,
      pids_limit: 128,
      memory_mb: 512,
      cpus_millicores: 256,
      tmpfs_size_mb: 64,
    },
    egress: { mode: "none" },
    created_at_ms: 1770000000000,
    last_activity_at_ms: 1770000050000,
    expires_at_ms: 1770003600000,
    idle_timeout_secs: 900,
    exec_count: 2,
    checkpoint_count: 1,
    termination_reason: null,
    terminated_at_ms: null,
    ...extra,
  };
}

function makeWorkspace(workspace_id, extra = {}) {
  return {
    workspace_id,
    label: `Atelier ${workspace_id.slice(0, 4)}`,
    owner_display_name: "Alice Martin",
    generation: 1,
    state: "RUNNING",
    runtime_kind: "kubernetes",
    ui_origin: "https://ws.dev.k8s.home.arpa",
    ui_base_path: `/ui-proxy/workspaces/${workspace_id}`,
    volume_name: `pvc-${workspace_id.slice(0, 6)}`,
    workload_name: `pod-${workspace_id.slice(0, 6)}`,
    updated_at: 1770000100,
    resources: { cpu_millicores: 256, memory_mib: 1152, storage_gib: 10, pids_limit: 128 },
    ...extra,
  };
}

function makeEphemeral(operation_id, extra = {}) {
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
    residual_pods: 0,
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

async function mountSessions(apiOverrides = {}, options = {}) {
  const {
    locale = "fr",
    mode = "personal",
    capabilitiesExtra = ["stop_session"],
    operationsOverrides = {},
    features = {},
    onSwitchContexts,
    onNavigate,
    onRef,
  } = options;
  const allowed = ["granted", "own_and_shared", "available"];
  const operations = catalogue({
    session_message_send: allowed,
    session_launch_prepare: allowed,
    session_launch: allowed,
    ...operationsOverrides,
  });
  const baseCtx = context("context-t4", mode);
  const effectiveCtx = {
    ...baseCtx,
    capabilities: [...baseCtx.capabilities, ...capabilitiesExtra],
    operations,
  };
  const api = {
    resources: async () => ({ items: [], next_cursor: null }),
    listPersistentWorkspaces: async () => [],
    sessionConversation: async (id) => ({ session_id: id, input_epoch: 1, status: "active", messages: [] }),
    sessionTargets: async () => ({ items: [], next_cursor: null }),
    ...apiOverrides,
  };
  const capabilities = {
    features: {
      persistent_sessions_enabled: Boolean(api.persistentSessions || api.persistentSessionPages),
      aifm_mode2_enabled: true,
      ...features,
    },
  };
  const harness = createShallowHarness("../src/views/SessionsView.tsx", "SessionsView", { locale, onRef });
  harness.render({
    api,
    context: effectiveCtx,
    capabilities,
    principal,
    refreshSignal: 0,
    onSwitchContexts,
    onNavigate,
  });
  await harness.settle(3);
  return harness;
}

// ============================================================================
// P1 — AUI-4398: Freeze reason & volume-removal controls during pending stop/revoke
// ============================================================================
test("P1 AUI-4398: ps-revoke, pw-kill, dws-kill and ephemeral-kill freeze inputs, show submitted choice while pending, and restore draft on error", async () => {
  const psPending = Promise.withResolvers();
  const wsPending = Promise.withResolvers();
  const dwsPending = Promise.withResolvers();
  const ws1 = makeWorkspace(uuid, {
    label: "Atelier Alpha",
    data_workspace_id: dwsUuidA,
    data_workspace_slug: "ws-rh",
  });
  const ui = await mountSessions(
    {
      persistentSessions: async () => [makePersistentSession(uuid)],
      revokePersistentSession: () => psPending.promise,
      listPersistentWorkspaces: async () => [ws1],
      killPersistentWorkspace: () => wsPending.promise,
      killDataWorkspace: () => dwsPending.promise,
    },
    { mode: "administration", capabilitiesExtra: ["stop_session", "manage_memberships"] },
  );
  try {
    // 1. ps-revoke-dialog with removeVolume=true (switch to isolated sub-tab per R2-V1-AUI-1598)
    ui.get("sessions-family-tab-isolated").onClick();
    ui.render();
    ui.get("ps-emergency-stop-btn").onClick();
    ui.render();
    ui.get("ps-revoke-reason-input").onChange({ target: { value: "Incident critique #42" } });
    ui.get("ps-revoke-remove-volume").onChange({ target: { checked: true } });
    ui.render();
    assert.equal(ui.get("ps-revoke-reason-input").disabled, false);
    assert.equal(ui.get("ps-revoke-remove-volume").disabled, false);

    ui.get("ps-revoke-dialog").onConfirm();
    ui.render();
    assert.equal(ui.get("ps-revoke-dialog").loading, true);
    assert.equal(ui.get("ps-revoke-reason-input").disabled, true);
    assert.equal(ui.get("ps-revoke-remove-volume").disabled, true);
    assert.equal(ui.get("ps-revoke-remove-volume").checked, true);
    assert.match(ui.text("ps-revoke-submitted-summary"), /retrait définitif du volume demandé/i);
    assert.match(ui.text("ps-revoke-submitted-summary"), /Incident critique #42/);

    // Reject -> draft restored & re-enabled
    psPending.reject(new Error("timeout"));
    await ui.settle(2);
    assert.equal(ui.get("ps-revoke-dialog").open, true);
    assert.equal(ui.get("ps-revoke-reason-input").disabled, false);
    assert.equal(ui.get("ps-revoke-remove-volume").disabled, false);
    assert.equal(ui.get("ps-revoke-reason-input").value, "Incident critique #42");
    assert.equal(ui.get("ps-revoke-remove-volume").checked, true);
    assert.equal(ui.get("ps-revoke-submitted-summary"), undefined);
    ui.get("ps-revoke-dialog").onClose();
    ui.render();

    // 2. pw-kill-dialog without volume removal (switch to workspaces sub-tab per R2-V1-AUI-1598)
    ui.get("sessions-family-tab-workspaces").onClick();
    ui.render();
    ui.get(`pw-kill-${uuid}`).onClick();
    ui.render();
    ui.get("pw-kill-reason-input").onChange({ target: { value: "Maintenance urgente" } });
    ui.render();
    ui.get("pw-kill-dialog").onConfirm();
    ui.render();
    assert.equal(ui.get("pw-kill-dialog").loading, true);
    assert.equal(ui.get("pw-kill-reason-input").disabled, true);
    assert.equal(ui.get("pw-kill-remove-volume").disabled, true);
    assert.match(ui.text("pw-kill-submitted-summary"), /volume persistant conservé/i);
    assert.match(ui.text("pw-kill-submitted-summary"), /Maintenance urgente/);

    wsPending.reject(new Error("upstream 503"));
    await ui.settle(2);
    assert.equal(ui.get("pw-kill-reason-input").disabled, false);
    assert.equal(ui.get("pw-kill-reason-input").value, "Maintenance urgente");
    assert.equal(ui.get("pw-kill-remove-volume").checked, false);
    ui.get("pw-kill-dialog").onClose();
    ui.render();

    // 3. dws-kill-dialog with removeVolumes=true
    ui.get("pw-ws-filter-ws-rh").onClick();
    ui.render();
    ui.get("pw-data-workspace-kill-switch-btn").onClick();
    ui.render();
    ui.get("dws-kill-reason-input").onChange({ target: { value: "Révocation collective RH" } });
    ui.get("dws-kill-remove-volumes").onChange({ target: { checked: true } });
    ui.render();
    ui.get("dws-kill-dialog").onConfirm();
    ui.render();
    assert.equal(ui.get("dws-kill-dialog").loading, true);
    assert.equal(ui.get("dws-kill-reason-input").disabled, true);
    assert.equal(ui.get("dws-kill-remove-volumes").disabled, true);
    assert.match(ui.text("dws-kill-submitted-summary"), /suppression définitive des volumes persistants demandée/i);
    assert.match(ui.text("dws-kill-submitted-summary"), /Révocation collective RH/);

    dwsPending.reject(new Error("audit unavailable"));
    await ui.settle(2);
    assert.equal(ui.get("dws-kill-dialog").open, true);
    assert.equal(ui.get("dws-kill-reason-input").disabled, false);
    assert.equal(ui.get("dws-kill-reason-input").value, "Révocation collective RH");
    assert.equal(ui.get("dws-kill-remove-volumes").checked, true);
  } finally {
    ui.unmount();
  }

  // 4. EphemeralSandboxesPanel kill dialog
  const ephPending = Promise.withResolvers();
  const sb = makeEphemeral(opUuidA);
  const panel = createShallowHarness("../src/components/EphemeralSandboxesPanel.tsx", "EphemeralSandboxesPanel");
  const baseProps = {
    data: {
      schema_version: "ai-guard.ephemeral-sandboxes.v1",
      enabled: true,
      items: [sb],
      active_count: 1,
      awaiting_approval_count: 0,
      destroyed_count: 0,
      residual_pods_total: 0,
    },
    loading: false,
    readFailed: false,
    canStop: true,
    busyIds: new Set(),
    locale: "fr",
    onRefresh: () => {},
    onKill: () => ephPending.promise,
  };
  try {
    panel.render(baseProps);
    panel.get("ephemeral-sandbox-kill-btn").onClick();
    panel.render();
    panel.get("ephemeral-kill-reason-input").onChange({ target: { value: "Stop sandbox test" } });
    panel.render();
    panel.get("ephemeral-sandbox-kill-dialog").onConfirm();
    panel.render({ ...baseProps, busyIds: new Set([opUuidA]) });
    assert.equal(panel.get("ephemeral-kill-reason-input").disabled, true);
    assert.match(panel.text("ephemeral-kill-submitted-summary"), /Stop sandbox test/);

    ephPending.resolve("Échec temporaire");
    await setImmediate();
    panel.render({ ...baseProps, busyIds: new Set() });
    assert.equal(panel.get("ephemeral-kill-reason-input").disabled, false);
    assert.equal(panel.get("ephemeral-kill-reason-input").value, "Stop sandbox test");
    assert.match(panel.text("ephemeral-kill-inline-error"), /Échec temporaire/);
  } finally {
    panel.unmount();
  }
});

// ============================================================================
// P2 — AUI-3198: Separate URL query parameter ps_q from fleet q
// ============================================================================
test("P2 AUI-3198: SessionsView ignores fleet ?q= and persists its own ?ps_q= without clobbering ?q=", async () => {
  const prevWindow = globalThis.window;
  let currentSearch = "?tab=sessions&q=Alice";
  globalThis.window = {
    location: {
      protocol: "https:",
      pathname: "/workspaces",
      get search() {
        return currentSearch;
      },
    },
    history: {
      state: {},
      replaceState: (_s, _t, url) => {
        const idx = url.indexOf("?");
        currentSearch = idx >= 0 ? url.slice(idx) : "";
      },
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  try {
    const ui = await mountSessions({
      persistentSessions: async () => [
        makePersistentSession(uuid, { image_ref: "ghcr.io/ovpt/codex:v1" }),
        makePersistentSession(secondUuid, { image_ref: "ghcr.io/ovpt/claude:v2" }),
      ],
    });
    try {
      // Fleet filter ?q=Alice must NOT initialize psSearch
      assert.equal(ui.get("ps-search-input").value, "");
      assert.equal(ui.getAll((n) => n.props?.["data-testid"] === "persistent-session-card").length, 2);

      // Typing a session filter writes ps_q while preserving q=Alice
      ui.get("ps-search-input").onChange({ target: { value: "codex" } });
      ui.render();
      const params = new URLSearchParams(currentSearch);
      assert.equal(params.get("q"), "Alice");
      assert.equal(params.get("ps_q"), "codex");
      assert.equal(ui.getAll((n) => n.props?.["data-testid"] === "persistent-session-card").length, 1);
    } finally {
      ui.unmount();
    }
  } finally {
    globalThis.window = prevWindow;
  }
});

// ============================================================================
// P2 — AUI-3602, P3 AUI-3603, P3 AUI-3605, P2 AUI-4745: Personal deck disclosure
// ============================================================================
test("P2 AUI-3602, P3 AUI-3603, P3 AUI-3605 & P2 AUI-4745: disclosure ring unclipped, secondary contrast, state-aware label, mobile scrollIntoView", async () => {
  const prevWindow = globalThis.window;
  const scrollCalls = [];
  globalThis.window = {
    innerHeight: 844,
    location: { protocol: "about:", pathname: "", search: "" },
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  try {
    for (const locale of ["fr", "en"]) {
      scrollCalls.length = 0;
      const ui = await mountSessions(
        {},
        {
          locale,
          mode: "administration",
          operationsOverrides: {
            session_launch_prepare: ["denied", "none", "unavailable"],
            session_launch: ["denied", "none", "unavailable"],
          },
          onRef: (testId, ref) => {
            if (testId === "sessions-personal-launch-toggle") {
              ref.current = { scrollIntoView: (opts) => scrollCalls.push(opts) };
            }
            if (testId === "sessions-personal-launch-content") {
              // Simulate newly inserted content starting below the 844px fold
              ref.current = { getBoundingClientRect: () => ({ top: 830, bottom: 1200 }) };
            }
          },
        },
      );
      try {
        const nomTab = ui.get("sessions-family-tab-nominative");
        if (nomTab) {
          nomTab.onClick();
          ui.render();
        }
        const cardClass = ui.get("sessions-personal-launch-disclosure").className ?? "";
        assert.doesNotMatch(cardClass, /overflow-hidden/, "AUI-3602: card must not clip focus ring");

        const hintProps = ui.get("sessions-personal-launch-hint");
        assert.match(hintProps.className, /text-\[var\(--ink-secondary\)\]/, "AUI-3603: use secondary ink for hover contrast");
        assert.doesNotMatch(hintProps.className, /text-\[var\(--ink-muted\)\]/);

        // Closed state text invites expanding
        const closedToggleText = ui.text("sessions-personal-launch-toggle");
        assert.match(closedToggleText, locale === "fr" ? /Déployer/i : /Expand/i);

        // Open disclosure -> text adapts to collapse (AUI-3605) & scrolls into view (AUI-4745)
        ui.get("sessions-personal-launch-toggle").onClick();
        ui.render();
        const openToggleText = ui.text("sessions-personal-launch-toggle");
        assert.match(openToggleText, locale === "fr" ? /Replier/i : /Collapse/i);
        assert.doesNotMatch(openToggleText, locale === "fr" ? /déployer/i : /expand/i);
        assert.equal(scrollCalls.length, 1, "AUI-4745: scrolls toggle+content into viewport when below fold");
        assert.deepEqual(scrollCalls[0], { behavior: "smooth", block: "start" });
      } finally {
        ui.unmount();
      }
    }
  } finally {
    globalThis.window = prevWindow;
  }
});

// ============================================================================
// P2 — AUI-4395: Late refresh must NOT overwrite newer history page navigation
// ============================================================================
test("P2 AUI-4395: shared generation prevents late refresh from overwriting newly requested history page in both response orders", async () => {
  const page1Active = [makePersistentSession(uuid, { state: "running" })];
  const page1History = [makePersistentSession(secondUuid, { state: "stopped", image_ref: "img:page1" })];
  const page2History = [makePersistentSession(thirdUuid, { state: "stopped", image_ref: "img:page2" })];

  let refreshDeferred = null;
  let page2Deferred = null;
  let callCount = 0;

  const ui = await mountSessions({
    persistentSessionPages: async (params) => {
      callCount += 1;
      if (callCount === 1) {
        return {
          version: 2,
          max_bytes: 262144,
          active: { items: page1Active, has_more: false, next_cursor: null },
          history: { items: page1History, has_more: true, next_cursor: "cursor-p2" },
        };
      }
      if (params.historyCursor === "cursor-p2") {
        if (page2Deferred) return page2Deferred.promise;
        return {
          version: 2,
          max_bytes: 262144,
          active: { items: page1Active, has_more: false, next_cursor: null },
          history: { items: page2History, has_more: true, next_cursor: "cursor-p3" },
        };
      }
      if (refreshDeferred) return refreshDeferred.promise;
      return {
        version: 2,
        max_bytes: 262144,
        active: { items: page1Active, has_more: false, next_cursor: null },
        history: { items: page1History, has_more: true, next_cursor: "cursor-p2" },
      };
    },
  });
  try {
    // Order 1: Refresh starts (slow), then user clicks Next Page (fast), then late refresh resolves
    refreshDeferred = Promise.withResolvers();
    const refreshBtn = ui.getAll(
      (n) => n.props?.["aria-label"] === I18N_FR.refresh && typeof n.props?.onClick === "function",
    )[0];
    refreshBtn.props.onClick();
    ui.render();

    // While refresh is in-flight, user clicks Next Page -> resolves immediately with page 2
    ui.get("ps-history-next-btn").onClick();
    await ui.settle(2);
    assert.match(ui.text("ps-page-scope"), /Page d’historique 2/);
    assert.match(ui.text("persistent-sessions-section"), /img:page2/);

    // Now the stale page-1 refresh resolves late -> MUST be ignored!
    refreshDeferred.resolve({
      version: 2,
      max_bytes: 262144,
      active: { items: page1Active, has_more: false, next_cursor: null },
      history: { items: page1History, has_more: true, next_cursor: "cursor-p2" },
    });
    await ui.settle(2);
    assert.match(ui.text("ps-page-scope"), /Page d’historique 2/);
    assert.match(ui.text("persistent-sessions-section"), /img:page2/);
    assert.doesNotMatch(ui.text("persistent-sessions-section"), /img:page1/);

    // Order 2: On page 2, refresh (cursor-p2) starts, then user clicks Prev Page (cursor=null, slow).
    // Even if refresh resolves FIRST while Prev Page is still pending, refresh must be ignored,
    // and then Prev Page resolves cleanly to page 1.
    const prevPageDeferred = Promise.withResolvers();
    refreshDeferred = Promise.withResolvers();
    page2Deferred = refreshDeferred;
    refreshBtn.props.onClick();
    ui.render();
    // Override next null-cursor call for Prev Page
    const origNext = prevPageDeferred;
    refreshDeferred = origNext;
    ui.get("ps-history-prev-btn").onClick();
    ui.render();
    // Stale page-2 refresh resolves first -> ignored because gen moved forward
    page2Deferred.resolve({
      version: 2,
      max_bytes: 262144,
      active: { items: page1Active, has_more: false, next_cursor: null },
      history: { items: page2History, has_more: true, next_cursor: "cursor-p3" },
    });
    await ui.settle(2);
    // Now Prev Page resolves -> page 1 applied consistently
    prevPageDeferred.resolve({
      version: 2,
      max_bytes: 262144,
      active: { items: page1Active, has_more: false, next_cursor: null },
      history: { items: page1History, has_more: true, next_cursor: "cursor-p2" },
    });
    await ui.settle(2);
    assert.match(ui.text("ps-page-scope"), /Page d’historique 1/);
    assert.match(ui.text("persistent-sessions-section"), /img:page1/);
  } finally {
    ui.unmount();
  }
});

// ============================================================================
// P2 — AUI-4396 & P3 AUI-4866: Empty workspaces text requires refresh + AI-Guard nowrap
// ============================================================================
test("P2 AUI-4396 & P3 AUI-4866: empty workspaces card asks to refresh (no false auto-appearance) and keeps AI-Guard non-breaking", async () => {
  let reads = 0;
  const ui = await mountSessions(
    {
      listPersistentWorkspaces: async () => {
        reads += 1;
        return reads === 1 ? [] : [makeWorkspace(uuid, { label: "Nouvel Atelier" })];
      },
    },
    { mode: "administration" },
  );
  try {
    const emptyText = ui.text("persistent-unleash-workspaces-empty");
    assert.doesNotMatch(emptyText, /apparaîtront ici dès leur création/i);
    assert.match(emptyText, /actualisez cette liste/i);
    const nowrapBrand = ui.getAll(
      (n) => n.type === "span" && n.props?.className?.includes("whitespace-nowrap") && textOf(n) === "AI-Guard",
    );
    assert.ok(nowrapBrand.length >= 1, "AUI-4866: AI-Guard wrapped in whitespace-nowrap");

    // Clicking explicit refresh loads the newly provisioned workspace
    ui.get("pw-empty-refresh-btn").onClick();
    await ui.settle(3);
    assert.ok(ui.get(`pw-row-${uuid}`));
    assert.match(ui.text("persistent-unleash-workspaces-card"), /Nouvel Atelier/);
    const cardNowrapBrand = ui.getAll(
      (n) => n.type === "span" && n.props?.className?.includes("whitespace-nowrap") && textOf(n) === "AI-Guard",
    );
    assert.ok(cardNowrapBrand.length >= 1);
  } finally {
    ui.unmount();
  }
});

// ============================================================================
// P2 — AUI-4397: Short dialog titles + breakable full image_ref in summaries
// ============================================================================
test("P2 AUI-4397: stop & revoke dialog titles omit long image_ref and keep break-all summary", async () => {
  const longImage = `registry.internal.corp.example/${"very-long-segment-".repeat(12)}:sha256-abcdef0123456789`;
  const ui = await mountSessions({
    persistentSessions: async () => [makePersistentSession(uuid, { image_ref: longImage })],
  });
  try {
    ui.get("ps-stop-btn").onClick();
    ui.render();
    assert.ok(!ui.get("ps-stop-dialog").title.includes(longImage), "stop title must stay short");
    assert.match(ui.get("ps-stop-dialog").title, new RegExp(`#${uuid.slice(0, 8)}`));
    assert.ok(ui.text("ps-stop-target-summary").includes(longImage));
    ui.get("ps-stop-dialog").onClose();
    ui.render();

    ui.get("ps-emergency-stop-btn").onClick();
    ui.render();
    assert.ok(!ui.get("ps-revoke-dialog").title.includes(longImage), "revoke title must stay short");
    assert.match(ui.get("ps-revoke-dialog").title, new RegExp(`#${uuid.slice(0, 8)}`));
    assert.ok(ui.text("ps-revoke-target-summary").includes(longImage));
  } finally {
    ui.unmount();
  }
});

// ============================================================================
// P2 — AUI-4431: Missing eph_inspect mission explains snapshot absence & offers return
// ============================================================================
test("P2 AUI-4431: missing eph_inspect mission shows explicit notice before returning to list", async () => {
  const prevWindow = globalThis.window;
  let currentSearch = `?eph_inspect=${opUuidMissing}`;
  globalThis.window = {
    location: {
      protocol: "https:",
      pathname: "/sessions",
      get search() {
        return currentSearch;
      },
    },
    history: {
      state: {},
      replaceState: (_s, _t, url) => {
        const idx = url.indexOf("?");
        currentSearch = idx >= 0 ? url.slice(idx) : "";
      },
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  try {
    const p = createShallowHarness("../src/components/EphemeralSandboxesPanel.tsx", "EphemeralSandboxesPanel");
    p.render({
      data: {
        schema_version: "ai-guard.ephemeral-sandboxes.v1",
        enabled: true,
        items: [makeEphemeral(opUuidA)],
        active_count: 1,
        awaiting_approval_count: 0,
        destroyed_count: 0,
        residual_pods_total: 0,
      },
      loading: false,
      readFailed: false,
      canStop: false,
      busyIds: new Set(),
      locale: "fr",
      onRefresh: () => {},
      onKill: async () => true,
    });
    await p.settle(1);
    const notice = p.text("ephemeral-inspect-missing-notice");
    assert.match(notice, /Mission introuvable dans le relevé chargé/);
    assert.match(notice, new RegExp(`#${opUuidMissing.slice(0, 8)}`));
    assert.doesNotMatch(notice, /n’existe plus/i);

    p.get("ephemeral-inspect-missing-back-btn").onClick();
    p.render();
    assert.equal(p.get("ephemeral-inspect-missing-notice"), undefined);
    assert.equal(new URLSearchParams(currentSearch).get("eph_inspect"), null);
    p.unmount();
  } finally {
    globalThis.window = prevWindow;
  }
});

// ============================================================================
// P2 — AUI-4610: Persistent visual <label> above manual target & revision fields
// ============================================================================
test("P2 AUI-4610: manual target and revision fields have persistent visual <label> elements", async () => {
  const ui = await mountSessions({
    sessionTargets: async () => ({ items: [] }),
  });
  try {
    ui.get("session-advanced-toggle").onClick();
    ui.render();
    const targetLabel = ui.get("manual-target-label");
    const revLabel = ui.get("manual-revision-label");
    const targetInput = ui.get("session-manual-target-input");
    const revInput = ui.get("session-manual-revision-input");
    assert.equal(targetLabel.htmlFor, targetInput.id);
    assert.equal(revLabel.htmlFor, revInput.id);
    assert.equal(ui.text("manual-target-label"), "Identifiant de la cible");
    assert.equal(ui.text("manual-revision-label"), "Révision");

    // Labels persist after typing values
    targetInput.onChange({ target: { value: uuid } });
    revInput.onChange({ target: { value: "12" } });
    ui.render();
    assert.equal(ui.text("manual-target-label"), "Identifiant de la cible");
    assert.equal(ui.text("manual-revision-label"), "Révision");
  } finally {
    ui.unmount();
  }
});

// ============================================================================
// P2 — AUI-4642, P2 AUI-4643, P3 AUI-4607: Qualified inspect labels, Unassigned filter, nowrap resource pairs
// ============================================================================
test("P2 AUI-4642, P2 AUI-4643 & P3 AUI-4607: qualified inspect aria-labels, unassigned workspace filter, and nowrap resource units", async () => {
  const wsAssigned = makeWorkspace(uuid, {
    label: "Atelier Alpha",
    data_workspace_id: dwsUuidA,
    data_workspace_slug: "ws-rh",
  });
  const wsUnassigned = makeWorkspace(secondUuid, {
    label: "Atelier Orphelin",
    data_workspace_id: undefined,
    data_workspace_slug: undefined,
  });
  const ui = await mountSessions(
    {
      listPersistentWorkspaces: async () => [wsAssigned, wsUnassigned],
    },
    { mode: "administration" },
  );
  try {
    // AUI-4642: qualified inspect aria-labels starting with visible verb
    assert.equal(ui.get(`pw-inspect-${uuid}`)["aria-label"], "Inspecter — Atelier Alpha");
    assert.equal(ui.get(`pw-inspect-${secondUuid}`)["aria-label"], "Inspecter — Atelier Orphelin");

    // AUI-4643: unassigned filter pill + row badge, subsets cover total, NO collective kill-switch for unassigned
    assert.match(ui.text("pw-ws-filter-all"), /Tous \(2\)/);
    assert.match(ui.text("pw-ws-filter-ws-rh"), /RH \(1\)/);
    assert.match(ui.text("pw-ws-filter-unassigned"), /Espace non renseigné \(1\)/);
    assert.match(ui.text(`pw-row-${secondUuid}`), /Espace non renseigné/);

    ui.get("pw-ws-filter-unassigned").onClick();
    ui.render();
    assert.equal(ui.get(`pw-row-${uuid}`), undefined);
    assert.ok(ui.get(`pw-row-${secondUuid}`));
    assert.equal(ui.get("pw-data-workspace-kill-switch-btn"), undefined, "no named kill-switch for unassigned group");

    // AUI-4607: each value+unit pair wrapped in whitespace-nowrap
    const rowNode = ui.getNode(`pw-row-${secondUuid}`);
    const nowrapSpans = collectNodes(rowNode)
      .filter((n) => n.type === "span" && n.props?.className?.includes("whitespace-nowrap"))
      .map(textOf);
    assert.ok(nowrapSpans.includes("0,256 vCPU"));
    assert.ok(nowrapSpans.includes("1152 Mio"));
    assert.ok(nowrapSpans.includes("10 Gio"));
  } finally {
    ui.unmount();
  }

  // AUI-4642 in EphemeralSandboxesPanel
  const p = createShallowHarness("../src/components/EphemeralSandboxesPanel.tsx", "EphemeralSandboxesPanel");
  p.render({
    data: {
      schema_version: "ai-guard.ephemeral-sandboxes.v1",
      enabled: true,
      items: [makeEphemeral(opUuidA), makeEphemeral(opUuidB)],
      active_count: 2,
      awaiting_approval_count: 0,
      destroyed_count: 0,
      residual_pods_total: 0,
    },
    loading: false,
    readFailed: false,
    canStop: false,
    busyIds: new Set(),
    locale: "fr",
    onRefresh: () => {},
    onKill: async () => true,
  });
  const inspectBtns = p.getAll((n) => n.props?.["data-testid"] === "ephemeral-sandbox-inspect-btn");
  assert.equal(inspectBtns.length, 2);
  assert.match(inspectBtns[0].props["aria-label"], new RegExp(`^Inspecter la preuve — .*#${opUuidA.slice(0, 8)}`));
  assert.match(inspectBtns[1].props["aria-label"], new RegExp(`^Inspecter la preuve — .*#${opUuidB.slice(0, 8)}`));
  assert.notEqual(inspectBtns[0].props["aria-label"], inspectBtns[1].props["aria-label"]);
  p.unmount();
});

// ============================================================================
// P2 — AUI-4744 & P2 AUI-4862: Admin view without prepare hides manual launch & states personal workspace in header
// ============================================================================
test("P2 AUI-4744 & P2 AUI-4862: administration view explains personal workspace in header and removes dead manual entry", async () => {
  let switched = 0;
  const uiAdmin = await mountSessions(
    {},
    {
      mode: "administration",
      operationsOverrides: {
        session_launch_prepare: ["denied", "none", "unavailable"],
        session_launch: ["denied", "none", "unavailable"],
      },
      onSwitchContexts: () => {
        switched += 1;
      },
    },
  );
  try {
    // AUI-4862: Header immediately states nominative launch goes through personal workspace + switch button
    assert.match(uiAdmin.text("sessions-header-subtitle"), /espace personnel/i);
    assert.ok(uiAdmin.get("sessions-header-switch-context-btn"));

    // Select nominative sub-tab (R2-V1-AUI-1598) then open disclosure to inspect left column (AUI-4744)
    const nomTab = uiAdmin.get("sessions-family-tab-nominative");
    if (nomTab) {
      nomTab.onClick();
      uiAdmin.render();
    }
    uiAdmin.get("sessions-personal-launch-toggle").onClick();
    uiAdmin.render();
    assert.equal(uiAdmin.get("session-advanced-toggle"), undefined, "AUI-4744: no dead manual entry in admin");
    assert.equal(uiAdmin.get("session-prepare-btn"), undefined);
    assert.match(uiAdmin.text("session-prepare-unavailable-notice"), /espace personnel/i);
    uiAdmin.get("session-prepare-switch-context-btn").onClick();
    assert.equal(switched, 1);
  } finally {
    uiAdmin.unmount();
  }

  // Personal profile WITH offers.prepare keeps manual entry available
  const uiPersonal = await mountSessions({}, { mode: "personal" });
  try {
    assert.ok(uiPersonal.get("session-advanced-toggle"));
    assert.ok(uiPersonal.get("session-prepare-btn"));
    assert.equal(uiPersonal.get("session-prepare-unavailable-notice"), undefined);
  } finally {
    uiPersonal.unmount();
  }
});

// ============================================================================
// P2 — AUI-4867 & P2 AUI-4868 & P3 AUI-4723: Empty target guidance, no false "Cible vérifiée", portrait stepper
// ============================================================================
test("P2 AUI-4867, P2 AUI-4868 & P3 AUI-4723: empty target guidance, non-checked how-it-works guide, horizontal mobile stepper", async () => {
  const ui = await mountSessions({
    sessionTargets: async () => ({ items: [], next_cursor: null }),
  });
  try {
    // AUI-4867: explains how to obtain a target when list is empty
    const targetGuide = ui.text("session-targets-empty-guide");
    assert.match(targetGuide, /administrateur/i);
    assert.match(targetGuide, /Actualiser/i);
    assert.match(targetGuide, /options avancées/i);
    assert.match(ui.text("sessions-empty-desc"), /administrateur|options avancées/i);

    // AUI-4868: how-it-works heading, infinitive/future phrasing, NEVER "Cible vérifiée" or green ShieldCheck
    assert.match(ui.text("sessions-empty-howto-heading"), /Comment fonctionne une session IA/i);
    const howtoText = ui.text("sessions-empty-howto");
    assert.doesNotMatch(howtoText, /Cible vérifiée|Verified target/i);
    assert.match(howtoText, /Préparer et vérifier la cible/i);
    const greenCheckmarks = collectNodes(ui.getNode("sessions-empty-howto")).filter(
      (n) => n.type === "ShieldCheck" || n.props?.className?.includes("emerald-solid"),
    );
    assert.equal(greenCheckmarks.length, 0, "AUI-4868: zero green checkmarks before selection");

    // AUI-4723: stepper stacks horizontally as full rows on portrait (< sm) and 3 cols on sm+
    const stepperClass = ui.get("session-launch-stepper").className;
    assert.match(stepperClass, /\bgrid-cols-1\b/);
    assert.match(stepperClass, /\bsm:grid-cols-3\b/);
  } finally {
    ui.unmount();
  }
});

// ============================================================================
// P3 — AUI-3389: vCPU conversion visible directly on persistent session card & drawer
// ============================================================================
test("P3 AUI-3389: persistent session card and inspection drawer display vCPU visibly with 3-decimal precision", async () => {
  for (const locale of ["fr", "en"]) {
    const ui = await mountSessions(
      {
        persistentSessions: async () => [
          makePersistentSession(uuid, { hardening: { cpus_millicores: 256, memory_mb: 512, pids_limit: 128 } }),
        ],
      },
      { locale },
    );
    try {
      const expectedVcpu = locale === "fr" ? "0,256 vCPU" : "0.256 vCPU";
      assert.ok(ui.text("ps-card-resources").includes(expectedVcpu), "vCPU visible in card text");
      ui.get("ps-inspect-btn").onClick();
      ui.render();
      assert.ok(ui.get("ps-inspection-drawer").summary.reason.includes(expectedVcpu));
    } finally {
      ui.unmount();
    }
  }
});

// ============================================================================
// P3 — AUI-4606, AUI-4863, AUI-4864, AUI-4865: EphemeralSandboxesPanel KPIs, agreement & 44px filters
// ============================================================================
test("P3 AUI-4606, AUI-4863, AUI-4864 & AUI-4865: explicit residual resources label, feminine Détruite, equal-height KPI cards, 44px cycle filters", () => {
  for (const locale of ["fr", "en"]) {
    const p = createShallowHarness("../src/components/EphemeralSandboxesPanel.tsx", "EphemeralSandboxesPanel", {
      locale,
    });
    p.render({
      data: {
        schema_version: "ai-guard.ephemeral-sandboxes.v1",
        enabled: true,
        items: [
          makeEphemeral(opUuidA, {
            display_status: "DESTROYED",
            terminal: true,
            cleanup_confirmed: true,
            resources_absent: true,
            residual_pods: 0,
          }),
        ],
        active_count: 0,
        awaiting_approval_count: 0,
        destroyed_count: 1,
        residual_pods_total: 0,
      },
      loading: false,
      readFailed: false,
      canStop: false,
      busyIds: new Set(),
      locale,
      onRefresh: () => {},
      onKill: async () => true,
    });

    // R2-VIS-B-010: concise KPI 4 label ("Nettoyages à confirmer" / "Cleanups to confirm")
    const residualLabel = p.text("ephemeral-kpi-residual-label");
    assert.match(residualLabel, locale === "fr" ? /Nettoyages à confirmer/i : /Cleanups to confirm/i);

    // AUI-4863: consistent feminine "Détruite" in FR stepper (both visible label and title, never masculine "Détruit")
    if (locale === "fr") {
      const destroyedStage = p.getAll((n) => n.props?.["data-stage"] === "DESTROYED")[0];
      assert.equal(destroyedStage.props.title, "Détruite");
      assert.equal(textOf(destroyedStage.props.children).trim(), "Détruite");
      assert.doesNotMatch(p.text("ephemeral-lifecycle-stepper"), /\bDétruit\b/);
    }

    // AUI-4864: all 4 KPI cards use flex h-full flex-col justify-between to align numbers
    const kpiGrid = p.getNode("ephemeral-sandboxes-kpis");
    const kpiCards = [kpiGrid.props.children].flat();
    assert.equal(kpiCards.length, 4);
    for (const card of kpiCards) {
      assert.match(card.props.className, /\bflex\b/);
      assert.match(card.props.className, /\bh-full\b/);
      assert.match(card.props.className, /\bflex-col\b/);
      assert.match(card.props.className, /\bjustify-between\b/);
    }

    // AUI-4865: all 4 lifecycle filter buttons have min-h-[44px]
    for (const id of ["all", "active", "awaiting", "destroyed"]) {
      assert.match(p.get(`ephemeral-filter-${id}`).className, /min-h-\[44px\]/);
    }
    p.unmount();
  }
});
