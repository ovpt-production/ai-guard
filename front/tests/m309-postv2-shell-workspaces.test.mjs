// M309 Post-V2 — Track shell-workspaces (Témoin Codex temoin-guard-choix + impeccable 0-hit + 17 AUI findings).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import React, { act } from "react";
import { createRequire } from "node:module";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { catalogue, context, secondUuid, uuid } from "./human-fixtures.mjs";
import { renderComponent, renderView, shallowView, textOf } from "./r2-view-harness.mjs";

const FRONT_ROOT = new URL("../", import.meta.url);
const readSrc = (rel) => readFileSync(new URL(rel, FRONT_ROOT), "utf8");

const NOW_SEC = Math.floor(Date.now() / 1000);
const FUTURE_EXPIRES = NOW_SEC + 3600 * 24;

function makeUuid(n) {
  return `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
}

function makeWorkspace(overrides = {}) {
  const id = overrides.workspace_id ?? uuid;
  return {
    schema_version: "aifm.persistent-workspace.v1",
    workspace_id: id,
    installation_id: secondUuid,
    tenant_id: "33333333-3333-4333-8333-333333333333",
    owner_principal_id: "local:inst:user-1",
    owner_display_name: "Alice Martin",
    label: "Espace Alpha",
    state: "RUNNING",
    generation: 2,
    runtime_kind: "kubernetes",
    image_digest: "sha256:" + "a".repeat(64),
    image_ref: "unleash:latest",
    volume_name: "vol-1",
    workload_name: "wl-1",
    ui_base_path: `/ui-proxy/workspaces/${id}`,
    resources: {
      cpu_millicores: 2000,
      memory_mib: 2048,
      storage_gib: 10,
      storage_mib: 512,
      pids_limit: 256,
    },
    idle_sleep_secs: 1800,
    ttl_secs: 86400,
    storage_bytes_used: 32 * 1024 * 1024,
    created_at: NOW_SEC - 7200,
    updated_at: NOW_SEC - 600,
    last_active_at: NOW_SEC - 300,
    expires_at: FUTURE_EXPIRES,
    ...overrides,
  };
}

function makeAdminCtx(ops = {
  resources_read: ["granted", "organization", "available"],
  memberships_manage: ["granted", "organization", "available"],
  grants_manage: ["granted", "organization", "available"],
}) {
  return {
    ...context("a".repeat(64), "administration"),
    capabilities: ["read_metadata", "read_tenant_metadata", "manage_memberships", "stop_session"],
    operations: catalogue(ops),
  };
}

function makePersonalCtx(ops = {}) {
  return {
    ...context("b".repeat(64), "personal"),
    capabilities: ["read_metadata", "stop_session"],
    operations: catalogue(ops),
  };
}

function makePrincipal() {
  return { kind: "human_local", installation_id: uuid, account_id: secondUuid };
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

// Lightweight TSX loader for exported pure helpers from src/*.tsx without needing browser globals.
function loadTsxModule(relPath, customDeps = {}) {
  const file = new URL(relPath, FRONT_ROOT);
  const require = createRequire(file);
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const mod = { exports: {} };
  const dummyWidget = new Proxy({}, { get: () => () => null });
  compileFunction(outputText, ["exports", "require", "module"])(
    mod.exports,
    (spec) => {
      if (spec in customDeps) return customDeps[spec];
      if (spec === "react") return React;
      if (spec === "lucide-react" || spec === "recharts") return dummyWidget;
      if (spec.endsWith(".tsx")) return dummyWidget;
      return require(spec);
    },
    mod,
  );
  return mod.exports;
}

// ---------------------------------------------------------------------------
// 0. Audit impeccable (app.css 0 hit structural guard)
// ---------------------------------------------------------------------------

test("impeccable: app.css uses full drawer borders (no side-tab) and omits unused animate-bounce", () => {
  const css = readSrc("src/styles/app.css");
  assert.ok(!css.includes("border-left: 1px solid"), "drawer must not use isolated border-left side-tab");
  assert.ok(!css.includes("border-right: 1px solid"), "left drawer must not use isolated border-right side-tab");
  assert.ok(!css.includes("animate-bounce"), "unused animate-bounce selector removed from reduced-motion rule");
  assert.ok(css.includes("dialog.ag-drawer {"), "drawer selector preserved");
  assert.ok(css.includes("border: 1px solid var(--ovpt-border-strong);"), "clean full border applied to drawers");
});

// ---------------------------------------------------------------------------
// 1. Témoin Codex temoin-guard-choix (Combobox + ActionSimulatorModal)
// ---------------------------------------------------------------------------

test("temoin-guard-choix: Combobox starts cursor at active option k (0,1,2) and ActionSimulator preserves target & result on echap, entree, retour_meme_choix and same host/isolation", async () => {
  // Compile PolicySimulatorWorkspace with REAL Combobox so full keyboard interaction is exercised end-to-end.
  const i18nMod = loadTsxModule("src/i18n/index.tsx", {
    "../router.ts": createRequire(import.meta.url)("../src/router.ts"),
  });
  const buttonMod = loadTsxModule("src/ui/Button.tsx");
  const badgeMod = loadTsxModule("src/ui/Badge.tsx");
  const comboboxMod = loadTsxModule("src/ui/Combobox.tsx", {
    "./Badge.tsx": badgeMod,
    "../i18n/index.tsx": i18nMod,
  });

  // Verify Combobox standalone for initial choice k = 0, 1, 2 across echap / entree / retour_meme_choix
  const actionOptions = [
    { value: "network_connect", label: "Connexion réseau sortante", hint: "api.github.com:443" },
    { value: "local_read", label: "Lecture de fichier", hint: "/workspace/README.md" },
    { value: "local_write", label: "Écriture de fichier", hint: "/workspace/src/app.ts" },
  ];

  for (const k of [0, 1, 2]) {
    const initialValue = actionOptions[k].value;
    for (const cas of ["echap", "entree", "retour_meme_choix"]) {
      const commits = [];
      const ui = await renderComponent(
        "ui",
        "Combobox",
        {
          dataTestId: "sim-action",
          options: actionOptions,
          value: initialValue,
          ariaLabel: "Type d’action",
          placeholder: "Choisir…",
          onChange(nextVal) {
            commits.push(nextVal);
          },
        },
        "fr",
      );
      try {
        const trigger = () => ui.get("sim-action");
        const input = () => ui.get("sim-action-search");
        const offered = () => ui.nodes.filter((n) => n.role === "option");
        const activeOption = () => offered().find((o) => o.id === input()?.["aria-activedescendant"]);

        await ui.do(() => trigger().onClick());
        assert.equal(trigger()["aria-expanded"], true, `k=${k} ${cas}: panel opened`);
        assert.equal(
          activeOption()?.["data-testid"],
          `sim-action-option-${initialValue}`,
          `k=${k} ${cas}: initial cursor MUST start at selected option k=${k}, never 0`,
        );

        const press = async (key) => {
          await ui.do(() =>
            input().onKeyDown({
              key,
              preventDefault() {},
              stopPropagation() {},
            }),
          );
        };

        if (cas === "echap") {
          await press("Escape");
          assert.deepEqual(commits, [], `k=${k} echap: must not emit onChange`);
        } else if (cas === "entree") {
          await press("Enter");
          assert.deepEqual(commits, [initialValue], `k=${k} entree: commits same option k=${k}`);
        } else {
          await press("ArrowDown");
          await press("ArrowUp");
          assert.equal(
            activeOption()?.["data-testid"],
            `sim-action-option-${initialValue}`,
            `k=${k} retour_meme_choix: cursor returned to k=${k}`,
          );
          await press("Enter");
          assert.deepEqual(commits, [initialValue], `k=${k} retour_meme_choix: commits same option k=${k}`);
        }
        assert.equal(trigger()["aria-expanded"], false, `k=${k} ${cas}: panel closed`);
      } finally {
        await ui.close();
      }
    }
  }

  // Verify PolicySimulatorWorkspace preserves custom target and current simulation verdict
  // when re-selecting the exact same actionKind, host target, or isolationMode.
  const simCalls = [];
  const api = {
    async simulatePolicy(payload) {
      simCalls.push(payload);
      return {
        verdict: "allow",
        reason_code: "allowed_by_policy",
        summary_fr: "Action autorisée par la politique courante.",
        summary_en: "Action allowed by current policy.",
        checks: [],
      };
    },
  };
  const capabilities = {
    version: 1,
    catalog: {
      action_kinds: [
        { id: "network_connect", aliases: [], label_fr: "Connexion réseau sortante", label_en: "Outbound network", target_kind: "host_port", example_target: "api.github.com:443" },
        { id: "local_read", aliases: [], label_fr: "Lecture de fichier", label_en: "File read", target_kind: "path", example_target: "/workspace/README.md" },
        { id: "local_write", aliases: [], label_fr: "Écriture de fichier", label_en: "File write", target_kind: "path", example_target: "/workspace/src/app.ts" },
      ],
      known_hosts: [
        { host: "api.github.com", port: 443, category: "code_hosting", label_fr: "GitHub API", label_en: "GitHub API" },
        { host: "registry.npmjs.org", port: 443, category: "package_registry", label_fr: "npm", label_en: "npm" },
      ],
    },
  };

  const simUi = await renderComponent(
    "components",
    "ActionSimulatorModal",
    {
      api,
      capabilities,
      standalone: true,
    },
    "fr",
  );
  // Render PolicySimulatorWorkspace directly via shallowView to verify handleActionChange / handleTargetChange / handleIsolationChange guards
  await simUi.close();

  const ws = shallowView(
    "components/ActionSimulatorModal",
    "PolicySimulatorWorkspace",
    { api, capabilities, standalone: true },
    "fr",
  );
  try {
    let nodes = ws.render();
    const byTestId = (id) => nodes.find((n) => n["data-testid"] === id || n.dataTestId === id);

    // Choose k=1 (local_read), enter custom target, run simulation
    byTestId("simulator-action-kind").onChange("local_read");
    nodes = ws.render();
    byTestId("simulator-target-input").onChange({ target: { value: "/workspace/custom-target.txt" } });
    nodes = ws.render();
    await byTestId("simulator-run-btn").onClick();
    nodes = await ws.settle();
    assert.ok(byTestId("simulator-result"), "simulation result rendered");
    assert.equal(byTestId("simulator-target-input").value, "/workspace/custom-target.txt");

    // Re-selecting same action (k=1), same target, and same isolation must preserve target AND result!
    byTestId("simulator-action-kind").onChange("local_read");
    nodes = ws.render();
    assert.equal(byTestId("simulator-target-input").value, "/workspace/custom-target.txt", "same action keeps custom target");
    assert.ok(byTestId("simulator-result"), "same action keeps simulation result");

    byTestId("simulator-target-input").onChange({ target: { value: "/workspace/custom-target.txt" } });
    nodes = ws.render();
    assert.ok(byTestId("simulator-result"), "same target keeps simulation result");

    byTestId("simulator-isolation-select").onValueChange("strict");
    nodes = ws.render();
    assert.ok(byTestId("simulator-result"), "same isolation keeps simulation result");

    // Same check on network_connect (k=0) with host combobox re-selection
    byTestId("simulator-action-kind").onChange("network_connect");
    nodes = ws.render();
    byTestId("simulator-target-combobox").onChange("registry.npmjs.org:443");
    nodes = ws.render();
    await byTestId("simulator-run-btn").onClick();
    nodes = await ws.settle();
    assert.ok(byTestId("simulator-result"), "network simulation result rendered");

    byTestId("simulator-target-combobox").onChange("registry.npmjs.org:443");
    nodes = ws.render();
    assert.ok(byTestId("simulator-result"), "same host selection in combobox keeps simulation result");
    assert.equal(byTestId("simulator-target-combobox").value, "registry.npmjs.org:443");

    // Verify openPanel explicitly resets cursor in Combobox.tsx
    const comboboxSrc = readSrc("src/ui/Combobox.tsx");
    assert.ok(
      comboboxSrc.includes("const openPanel = () => {\n    if (disabled) return;\n    setCursor(null);"),
      "Combobox.openPanel explicitly clears stale cursor before opening",
    );
    assert.ok(typeof comboboxMod.Combobox === "function");
  } finally {
    ws.close();
  }
});

// ---------------------------------------------------------------------------
// 2. Shell, Navigation, Palette, Contexts & RelativeTime
// ---------------------------------------------------------------------------

test("AUI-5028: mobile header brand button has >=44px active height without scaling BrandMark, and mobile menu button is 44x44px", () => {
  const appSrc = readSrc("src/App.tsx");
  const brandSection = appSrc.slice(
    appSrc.indexOf('data-testid="mobile-menu-open"'),
    appSrc.indexOf('data-testid="header-brand-static"'),
  );
  assert.ok(
    brandSection.includes("min-h-[44px] min-w-[44px] h-11 w-11"),
    "mobile-menu-open meets 44x44px target",
  );
  assert.ok(
    brandSection.includes('data-testid="header-brand-btn"') &&
      brandSection.includes("inline-flex min-h-[44px] items-center py-1.5"),
    "header-brand-btn provides >=44px hit height with vertical padding",
  );
  assert.ok(brandSection.includes("<BrandMark compact />"), "BrandMark compact visual size unchanged");
});

test("AUI-5032: 1280px mono-bar header adapts secondary chrome to 2xl so sign-out button never overflows horizontally", () => {
  const appSrc = readSrc("src/App.tsx");
  const headerBlock = appSrc.slice(appSrc.indexOf("<header "), appSrc.indexOf("</header>"));

  assert.ok(
    headerBlock.includes('<div className="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-1">'),
    "left header group drops rigid shrink-0 and flexes cleanly",
  );
  assert.ok(
    !headerBlock.includes('data-testid="primary-nav"\n                className="hidden lg:flex items-center gap-0.5 xl:gap-1 min-w-0 shrink-0'),
    "primary-nav no longer locks shrink-0",
  );
  assert.ok(
    headerBlock.includes('<span className="hidden 2xl:inline-flex shrink-0">{item.icon}</span>'),
    "nav icons deferred to 2xl (1536px)",
  );
  assert.ok(
    headerBlock.includes("xl:max-w-[240px] 2xl:max-w-[260px]"),
    "identity trigger bounded at xl (240px per R2-VIS-B-013) and expanded at 2xl",
  );
  assert.ok(
    headerBlock.includes('data-testid="header-context-mode"') &&
      headerBlock.includes('className="hidden xl:inline-flex shrink-0'),
    "context mode badge visible from xl (1280px, R2-VIS-B-013) with short Admin/Perso label",
  );
  assert.ok(
    headerBlock.includes('data-testid="header-signout-btn"') &&
      headerBlock.includes("2xl:w-auto 2xl:px-2.5") &&
      headerBlock.includes('<span className="hidden 2xl:inline">{t("signOut")}</span>') &&
      headerBlock.includes('title={t("signOut")}'),
    "sign-out text label deferred to 2xl with full aria-label & title tooltip",
  );
});

test("AUI-5181: storage-unavailable screen hides Configuration when absent and labels Return button from the actual resolved destination across all 4 combinations", () => {
  const appMod = loadTsxModule("src/App.tsx");
  const { resolveStorageUnavailableActions } = appMod;
  assert.equal(typeof resolveStorageUnavailableActions, "function");

  const configItem = { id: "configuration", label: "Configuration" };
  const overviewItem = { id: "overview", label: "Synthèse" };
  const sessionsItem = { id: "sessions", label: "Espaces & sessions" };

  // 1. With Configuration + With Overview
  const c1Fr = resolveStorageUnavailableActions({
    allNavItems: [overviewItem, sessionsItem, configItem],
    defaultDest: "overview",
    locale: "fr",
    configLabel: "Configuration",
  });
  assert.equal(c1Fr.showConfiguration, true);
  assert.equal(c1Fr.returnView, "overview");
  assert.equal(c1Fr.returnLabel, "Retour à la synthèse");

  // 2. Without Configuration + With Overview
  const c2En = resolveStorageUnavailableActions({
    allNavItems: [overviewItem, sessionsItem],
    defaultDest: "overview",
    locale: "en",
    configLabel: "Settings",
  });
  assert.equal(c2En.showConfiguration, false);
  assert.equal(c2En.returnView, "overview");
  assert.equal(c2En.returnLabel, "Return to overview");

  // 3. With Configuration + Without Overview (fallback to sessions)
  const c3Fr = resolveStorageUnavailableActions({
    allNavItems: [sessionsItem, configItem],
    defaultDest: "sessions",
    locale: "fr",
    configLabel: "Configuration",
  });
  assert.equal(c3Fr.showConfiguration, true);
  assert.equal(c3Fr.returnView, "workspaces");
  assert.equal(c3Fr.returnLabel, "Retour à : Espaces & sessions");

  // 4. Without Configuration + Without Overview (fallback to sessions or authorized home)
  const c4En = resolveStorageUnavailableActions({
    allNavItems: [{ id: "sessions", label: "Workspaces" }],
    defaultDest: "sessions",
    locale: "en",
    configLabel: "Settings",
  });
  assert.equal(c4En.showConfiguration, false);
  assert.equal(c4En.returnView, "workspaces");
  assert.equal(c4En.returnLabel, "Return to: Workspaces");

  const c4Empty = resolveStorageUnavailableActions({
    allNavItems: [],
    defaultDest: null,
    locale: "fr",
    configLabel: "Configuration",
  });
  assert.equal(c4Empty.showConfiguration, false);
  assert.equal(c4Empty.returnView, "contexts");
  assert.equal(c4Empty.returnLabel, "Retourner à l’accueil autorisé");

  const appSrc = readSrc("src/App.tsx");
  assert.ok(
    appSrc.includes("resolveStorageUnavailableActions({") &&
      appSrc.includes("{storageActions.showConfiguration ? (") &&
      appSrc.includes("{storageActions.returnLabel}"),
    "App.tsx renders storage-unavailable buttons strictly via resolveStorageUnavailableActions",
  );
});

test("AUI-5158: App.tsx passes autoOpenDraft and autoOpenNew to EgressView without inline fallback draft literal on render", () => {
  const appSrc = readSrc("src/App.tsx");
  const egressCallStart = appSrc.indexOf("<EgressView");
  const egressCallEnd = appSrc.indexOf("/>", egressCallStart);
  const egressBlock = appSrc.slice(egressCallStart, egressCallEnd);

  assert.ok(egressBlock.includes("autoOpenDraft={egressAutoDraft}"), "passes egressAutoDraft directly");
  assert.ok(
    egressBlock.includes('autoOpenNew={view === "egress_new" && can(context, "egress_grant_approve")}'),
    "passes explicit autoOpenNew boolean prop",
  );
  assert.ok(
    !egressBlock.includes('{ selector: "tenant", destinations: [], ttlHours: 24 }'),
    "never creates an inline empty draft object literal during render",
  );
});

test("AUI-5186: ContextsView includes overview for summary_read admin, uses neutral text for unlisted available ops, and reserves empty message for zero available ops", () => {
  const makeIdentity = (ctx) => ({
    version: 1,
    principal: makePrincipal(),
    display_name: "Admin Test",
    authentication: { method: "local_credential", credential_id: uuid, expires_at: null },
    contexts: [ctx],
    contexts_complete: true,
    read_profiles: {
      broker_registry: "human_broker_registry_owned_v1",
      worker_registry: "human_worker_registry_owned_v1",
    },
  });

  // 1. Admin with ONLY summary_read
  const summaryOnlyAdmin = makeAdminCtx({
    summary_read: ["granted", "tenant", "available"],
  });
  for (const [locale, expected] of [
    ["fr", "Usages autorisés : synthèse."],
    ["en", "Allowed actions: overview."],
  ]) {
    const ui = shallowView(
      "views/ContextsView",
      "ContextsView",
      {
        identity: makeIdentity(summaryOnlyAdmin),
        activeContextId: null,
        loading: false,
        onSelect() {},
        onRefreshIdentity() {},
      },
      locale,
    );
    try {
      const txt = textOf(ui.render());
      assert.ok(txt.includes(expected), `${locale}: summary_read alone must display "${expected}" (got: ${txt})`);
      assert.ok(!txt.includes("Aucune opération active") && !txt.includes("No active operations"));
    } finally {
      ui.close();
    }
  }

  // 2. Admin with an unlisted operation available (e.g. resources_read) -> neutral non-empty message
  const unlistedOnlyAdmin = makeAdminCtx({
    resources_read: ["granted", "tenant", "available"],
  });
  for (const [locale, expected] of [
    ["fr", "Opérations autorisées disponibles dans cet espace."],
    ["en", "Authorized operations available in this space."],
  ]) {
    const ui = shallowView(
      "views/ContextsView",
      "ContextsView",
      {
        identity: makeIdentity(unlistedOnlyAdmin),
        activeContextId: null,
        loading: false,
        onSelect() {},
        onRefreshIdentity() {},
      },
      locale,
    );
    try {
      const txt = textOf(ui.render());
      assert.ok(txt.includes(expected), `${locale}: unlisted available op must show neutral copy (got: ${txt})`);
    } finally {
      ui.close();
    }
  }

  // 3. Truly empty context (no available operation) -> explicit empty copy
  const emptyAdmin = makeAdminCtx({});
  for (const [locale, expected] of [
    ["fr", "Aucune opération active sur cet espace."],
    ["en", "No active operations in this space."],
  ]) {
    const ui = shallowView(
      "views/ContextsView",
      "ContextsView",
      {
        identity: makeIdentity(emptyAdmin),
        activeContextId: null,
        loading: false,
        onSelect() {},
        onRefreshIdentity() {},
      },
      locale,
    );
    try {
      const txt = textOf(ui.render());
      assert.ok(txt.includes(expected), `${locale}: truly empty context must display empty copy (got: ${txt})`);
    } finally {
      ui.close();
    }
  }
});

test("AUI-5027: header command palette shortcut displays ⌘K on Apple platforms and Ctrl+K on Windows/Linux with accessible label", () => {
  const { isApplePlatform, commandPaletteShortcutLabel } = loadTsxModule("src/App.tsx");
  assert.equal(isApplePlatform({ userAgentData: { platform: "macOS" } }), true);
  assert.equal(commandPaletteShortcutLabel({ userAgentData: { platform: "macOS" } }), "⌘K");
  assert.equal(commandPaletteShortcutLabel({ platform: "MacIntel" }), "⌘K");
  assert.equal(commandPaletteShortcutLabel({ userAgent: "Mozilla/5.0 (iPad; CPU OS 17_0)" }), "⌘K");

  assert.equal(isApplePlatform({ userAgentData: { platform: "Windows" } }), false);
  assert.equal(commandPaletteShortcutLabel({ userAgentData: { platform: "Windows" } }), "Ctrl+K");
  assert.equal(commandPaletteShortcutLabel({ platform: "Linux x86_64" }), "Ctrl+K");
  assert.equal(commandPaletteShortcutLabel({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)" }), "Ctrl+K");
  assert.equal(commandPaletteShortcutLabel(null), "Ctrl+K");

  const appSrc = readSrc("src/App.tsx");
  assert.ok(
    appSrc.includes('aria-label={`${t("commandPaletteTitle")} (${paletteShortcutLabel})`}') &&
      appSrc.includes('title={`${t("commandPaletteTitle")} (${paletteShortcutLabel})`}') &&
      appSrc.includes("{paletteShortcutLabel}"),
    "header-palette-btn binds platform-aware shortcut in kbd chip, aria-label, and title",
  );
});

test("AUI-5034: desktop active nav destination exposes high-contrast border and bottom accent bar while keeping aria-current and avoiding side-tab", () => {
  const appSrc = readSrc("src/App.tsx");
  const navStart = appSrc.indexOf('data-testid="primary-nav"');
  const navEnd = appSrc.indexOf("</nav>", navStart);
  const navBlock = appSrc.slice(navStart, navEnd);

  assert.ok(navBlock.includes('aria-current={active ? "page" : undefined}'), "aria-current preserved");
  assert.ok(
    navBlock.includes("border-[var(--ovpt-accent)] bg-[var(--ovpt-accent-subtle)]") &&
      navBlock.includes("after:bottom-1 after:h-0.5 after:rounded-full after:bg-[var(--ovpt-accent)]"),
    "active desktop nav button uses accent border + bottom indicator distinct from focus ring",
  );
  assert.ok(!navBlock.includes("border-l-2") && !navBlock.includes("border-r-2"), "no side-tab border");
});

test("AUI-5083: CommandPaletteModal shows visible command count and scroll continuation cue for long lists, updating on filter and hiding for short lists", async () => {
  const makeActions = (count) =>
    Array.from({ length: count }, (_, i) => ({
      id: `cmd-${i + 1}`,
      label: `Commande ${i + 1}`,
      group: i < 6 ? "Navigation" : "Préférences",
      onSelect() {},
    }));

  // 1. Long list (17 items) in FR and EN
  for (const locale of ["fr", "en"]) {
    const ui = await renderComponent(
      "components",
      "CommandPaletteModal",
      {
        open: true,
        onClose() {},
        actions: makeActions(17),
      },
      locale,
    );
    try {
      const countBar = ui.get("palette-count-bar");
      assert.ok(countBar, `${locale}: visible palette-count-bar rendered`);
      const countTxt = textOf(countBar);
      assert.ok(
        locale === "fr" ? countTxt.includes("17 commandes") : countTxt.includes("17 commands"),
        `${locale}: count bar displays 17 commands (got: ${countTxt})`,
      );
      const moreCue = ui.get("palette-more-indicator");
      assert.ok(moreCue, `${locale}: scroll continuation cue shown for 17 commands`);
      const moreTxt = textOf(moreCue);
      assert.ok(
        locale === "fr" ? moreTxt.includes("11 autres") : moreTxt.includes("11 more"),
        `${locale}: continuation cue states remaining off-screen count (got: ${moreTxt})`,
      );
      assert.ok(ui.get("palette-status"), "screen reader palette-status preserved");

      // Filtering down to 2 items updates count bar ("2 sur 17" / "2 of 17") and hides continuation cue
      await ui.do(() => ui.get("palette-search-input").onChange({ target: { value: "Commande 17" } }));
      const filteredCountTxt = textOf(ui.get("palette-count-bar"));
      assert.ok(
        locale === "fr"
          ? filteredCountTxt.includes("1 sur 17 commandes")
          : filteredCountTxt.includes("1 of 17 commands"),
        `${locale}: filtered count bar shows subset of total (got: ${filteredCountTxt})`,
      );
      assert.equal(ui.get("palette-more-indicator"), undefined, `${locale}: continuation cue hidden for <= 6 results`);
    } finally {
      await ui.close();
    }
  }

  // 2. Short list (3 items): shows count bar, never shows scroll continuation cue
  const shortUi = await renderComponent(
    "components",
    "CommandPaletteModal",
    {
      open: true,
      onClose() {},
      actions: makeActions(3),
    },
    "fr",
  );
  try {
    assert.ok(textOf(shortUi.get("palette-count-bar")).includes("3 commandes"));
    assert.equal(shortUi.get("palette-more-indicator"), undefined, "no continuation cue for 3 items");
  } finally {
    await shortUi.close();
  }
});

test("AUI-5157: RelativeTime shared clock batches bulk mounts/unmounts in O(N) instead of O(N²), stops timer cleanly on last unmount, and fires near-expiry tick", async () => {
  const relMod = loadTsxModule("src/ui/RelativeTime.tsx", {
    "../i18n/index.tsx": { useI18n: () => ({ locale: "fr" }) },
  });
  const { subscribeRelativeClock, getRelativeClockStats, resetRelativeClockEvalCount } = relMod;

  const flushMicrotasks = () => new Promise((resolve) => queueMicrotask(() => queueMicrotask(resolve)));

  // 1. Bulk mount & unmount of 100 dates -> O(N) = 100 evals (was 5,050!)
  resetRelativeClockEvalCount();
  const baseNow = Date.now();
  const unsubs100 = [];
  for (let i = 0; i < 100; i += 1) {
    unsubs100.push(subscribeRelativeClock(baseNow - (i + 120) * 1000, () => {}));
  }
  await flushMicrotasks();
  const stats100 = getRelativeClockStats();
  assert.equal(stats100.subscriberCount, 100);
  assert.equal(stats100.hasActiveTimer, true);
  assert.equal(stats100.evalCount, 100, `100 mounts must evaluate nextDelay 100 times (O(N)), got ${stats100.evalCount}`);

  resetRelativeClockEvalCount();
  for (const unsub of unsubs100) unsub();
  await flushMicrotasks();
  const afterUnmount100 = getRelativeClockStats();
  assert.equal(afterUnmount100.subscriberCount, 0);
  assert.equal(afterUnmount100.hasActiveTimer, false, "timer stopped cleanly after last unmount");
  assert.equal(afterUnmount100.evalCount, 0, "bulk unmount to empty performs 0 evaluations");

  // 2. Bulk mount & unmount of 1,000 dates -> O(N) = 1,000 evals (was 500,500!)
  resetRelativeClockEvalCount();
  const unsubs1000 = [];
  for (let i = 0; i < 1000; i += 1) {
    unsubs1000.push(subscribeRelativeClock(baseNow - (i + 120) * 1000, () => {}));
  }
  await flushMicrotasks();
  const stats1000 = getRelativeClockStats();
  assert.equal(stats1000.subscriberCount, 1000);
  assert.equal(stats1000.hasActiveTimer, true);
  assert.equal(stats1000.evalCount, 1000, `1000 mounts must evaluate nextDelay 1000 times (O(N)), got ${stats1000.evalCount}`);

  resetRelativeClockEvalCount();
  for (const unsub of unsubs1000) unsub();
  await flushMicrotasks();
  assert.equal(getRelativeClockStats().subscriberCount, 0);
  assert.equal(getRelativeClockStats().hasActiveTimer, false);
  assert.equal(getRelativeClockStats().evalCount, 0);

  // 3. Near-expiry timestamp (~150ms ahead -> clamped to 500ms delay) fires listener cleanly
  let ticks = 0;
  const unsubNear = subscribeRelativeClock(Date.now() + 150, () => {
    ticks += 1;
  });
  try {
    await new Promise((r) => setTimeout(r, 650));
    assert.ok(ticks >= 1, `near-expiry subscriber must fire (ticks=${ticks})`);
  } finally {
    unsubNear();
  }
  assert.equal(getRelativeClockStats().subscriberCount, 0);
  assert.equal(getRelativeClockStats().hasActiveTimer, false);
});

test("AUI-3203: single OVPT · AI-Guard footer signature across personal mode, context chooser, administration mode, and LoginView", () => {
  const appSrc = readSrc("src/App.tsx");
  const footerStart = appSrc.indexOf("<footer ");
  const footerEnd = appSrc.indexOf("</footer>", footerStart);
  assert.ok(footerStart >= 0 && footerEnd > footerStart, "footer block exists in App.tsx");
  const footerBlock = appSrc.slice(footerStart, footerEnd);

  // Count literal "OVPT · AI-Guard" occurrences in footer: MUST be strictly 1
  const footerMatches = footerBlock.match(/OVPT · AI-Guard/g) ?? [];
  assert.equal(footerMatches.length, 1, `footer must contain exactly 1 OVPT · AI-Guard span (found ${footerMatches.length})`);
  // Personal mode (isAdminContext=false) & context chooser (context=null => isAdminContext=false) render null instead of a duplicate brand span
  assert.ok(
    footerBlock.includes("{isAdminContext ? <BuildIdentityPill announce={false} /> : null}"),
    "non-admin and context-chooser modes render null beside the single brand span",
  );
  // LoginView has no duplicate footer block
  const loginSrc = readSrc("src/views/LoginView.tsx");
  assert.equal(loginSrc.includes("<footer"), false, "LoginView has no duplicate footer signature");
});

test("AUI-4389: RelativeTime disclosure summary has >=24px min-height, toggles exact/relative timestamp, and preserves focus", async () => {
  const iso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const ui = await renderComponent("ui", "RelativeTime", { iso }, "fr");
  try {
    const details = ui.nodes.find((n) => n.tag === "details");
    const summary = ui.nodes.find((n) => n.tag === "summary");
    assert.ok(details && summary, "RelativeTime renders <details>/<summary> disclosure");
    assert.ok(
      String(summary.className).includes("min-h-[24px]"),
      `summary must enforce min-h-[24px] (got: ${summary.className})`,
    );
    const initialText = textOf(summary);
    assert.equal(details.open, false);

    // Toggle to exact timestamp
    await ui.do(() => details.onToggle({ currentTarget: { open: true } }));
    const detailsOpen = ui.nodes.find((n) => n.tag === "details");
    const summaryOpen = ui.nodes.find((n) => n.tag === "summary");
    assert.equal(detailsOpen.open, true);
    assert.notEqual(textOf(summaryOpen), initialText, "toggling disclosure switches relative to exact timestamp");
    assert.ok(String(summaryOpen["aria-label"]).includes("afficher la date relative"));

    // Toggle back to relative timestamp
    await ui.do(() => detailsOpen.onToggle({ currentTarget: { open: false } }));
    assert.equal(ui.nodes.find((n) => n.tag === "details").open, false);

    // Ensure app.css does not override summary min-height
    const appCss = readSrc("src/styles/app.css");
    assert.equal(/summary\s*\{[^}]*min-height\s*:\s*0/.test(appCss), false, "app.css does not reset summary min-height");
  } finally {
    await ui.close();
  }
});

// ---------------------------------------------------------------------------
// 3. Workspaces & Launch (WorkspaceLaunchView + WorkspacesView)
// ---------------------------------------------------------------------------

test("AUI-5187: WorkspaceLaunchView exposes aria-current='step' on active step and localized sr-only states without aria-live on the list", async () => {
  for (const locale of ["fr", "en"]) {
    const ticketGate = deferred();
    const api = {
      async persistentWorkspaceReadiness() {
        return { ready: true, state: "RUNNING", stage: "ready", transition_active: false, expired: false };
      },
      async startPersistentWorkspace() {},
      issuePersistentWorkspaceUiTicket() {
        return ticketGate.promise;
      },
    };
    const ui = await renderView(
      "WorkspaceLaunchView",
      {
        api,
        workspaceId: uuid,
        onBack() {},
        initialPollDelayMs: 5,
      },
      locale,
    );
    try {
      // Wait for step 1 (prepare) to complete and step 2 (ticket) to become active
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      await ui.do();

      const ol = ui.nodes.find((n) => n.tag === "ol");
      assert.equal(ol?.["aria-live"], undefined, "step list must not declare aria-live");

      const step1 = ui.get("workspace-launch-step-prepare");
      const step2 = ui.get("workspace-launch-step-ticket");
      const step3 = ui.get("workspace-launch-step-redirect");

      assert.equal(step1["data-step-state"], "done");
      assert.equal(step1["aria-current"], undefined);
      assert.ok(textOf(step1).includes(locale === "fr" ? "Terminée" : "Completed"));

      assert.equal(step2["data-step-state"], "active");
      assert.equal(step2["aria-current"], "step", `${locale}: active step sets aria-current="step"`);
      assert.ok(textOf(step2).includes(locale === "fr" ? "En cours" : "In progress"));

      assert.equal(step3["data-step-state"], "pending");
      assert.equal(step3["aria-current"], undefined);
      assert.ok(textOf(step3).includes(locale === "fr" ? "À venir" : "Pending"));

      // Reject ticket issuance -> step 2 becomes failed (aria-current cleared, sr-only says En échec / Failed)
      ticketGate.reject(new Error("ticket_failed"));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      await ui.do();

      const step2Failed = ui.get("workspace-launch-step-ticket");
      assert.equal(step2Failed["data-step-state"], "failed");
      assert.equal(step2Failed["aria-current"], undefined, "failed step clears aria-current");
      assert.ok(textOf(step2Failed).includes(locale === "fr" ? "En échec" : "Failed"));
    } finally {
      await ui.close();
    }
  }
});

test("AUI-5188: WorkspacesView fleet pagination clamps fleetPage when list shrinks from 61 to 21 so a single Previous click lands on page 1", async () => {
  let currentList = Array.from({ length: 61 }, (_, i) =>
    makeWorkspace({ workspace_id: makeUuid(i + 1), label: `Espace ${i + 1}` }),
  );
  const api = {
    async listPersistentWorkspaces() {
      return currentList;
    },
  };
  const ui = await renderView(
    "WorkspacesView",
    {
      api,
      context: makeAdminCtx(),
      capabilities: null,
      principal: makePrincipal(),
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  try {
    await ui.do();
    // Advance from page 1 -> 2 -> 3 -> 4 (61 items => 4 pages)
    for (let step = 0; step < 3; step += 1) {
      await ui.do(() => ui.get("fleet-page-next").onClick());
    }
    assert.ok(textOf(ui.get("fleet-pagination")).includes("Page 4 / 4"), "reached page 4 / 4");

    // Shrink fleet to 21 items (2 pages) and trigger refresh
    currentList = currentList.slice(0, 21);
    await ui.change({ refreshSignal: 1 });
    await ui.do();
    assert.ok(textOf(ui.get("fleet-pagination")).includes("Page 2 / 2"), "clamped to Page 2 / 2");

    // ONE click on Previous MUST go straight to Page 1 / 2!
    await ui.do(() => ui.get("fleet-page-prev").onClick());
    assert.ok(textOf(ui.get("fleet-pagination")).includes("Page 1 / 2"), "single Previous click lands on Page 1 / 2");
  } finally {
    await ui.close();
  }
});

test("AUI-5189: all workspace action buttons obey WCAG 2.5.3 Label in Name (aria-label starts with exact visible label) in FR and EN", async () => {
  const wsPrimary = makeWorkspace({ workspace_id: makeUuid(1), label: "Alpha Lab", state: "RUNNING" });
  const wsOther = makeWorkspace({ workspace_id: makeUuid(2), label: "Beta Lab", state: "PAUSED" });

  for (const locale of ["fr", "en"]) {
    // 1. Personal mode (primary + other workspace cards)
    const personalUi = await renderView(
      "WorkspacesView",
      {
        api: { async listPersistentWorkspaces() { return [wsPrimary, wsOther]; } },
        context: makePersonalCtx(),
        capabilities: null,
        principal: makePrincipal(),
        refreshSignal: 0,
        onOpenWorkspaceLaunch() {},
        onOpenWorkspaceDetail() {},
        onBackToWorkspaces() {},
      },
      locale,
    );
    try {
      await personalUi.do();
      const openHero = personalUi.get("workspace-open-unleash-btn");
      const openHeroVisible = textOf(openHero).trim();
      assert.ok(
        String(openHero["aria-label"]).startsWith(openHeroVisible) &&
          String(openHero["aria-label"]).includes("Alpha Lab"),
        `${locale} personal open: "${openHero["aria-label"]}" must start with "${openHeroVisible}"`,
      );

      // Other workspace Details button
      const otherDetails = personalUi.nodes.find(
        (n) => textOf(n).trim() === (locale === "fr" ? "Détails" : "Details") && typeof n["aria-label"] === "string",
      );
      assert.ok(otherDetails, `${locale}: other Details button rendered`);
      assert.equal(
        otherDetails["aria-label"],
        locale === "fr" ? "Détails — Beta Lab" : "Details — Beta Lab",
      );
    } finally {
      await personalUi.close();
    }

    // 2. Admin detail card + fleet table rows
    const adminUi = await renderView(
      "WorkspacesView",
      {
        api: { async listPersistentWorkspaces() { return [wsPrimary, wsOther]; } },
        context: makeAdminCtx(),
        capabilities: null,
        principal: makePrincipal(),
        refreshSignal: 0,
        selectedWorkspaceId: wsPrimary.workspace_id,
        onOpenWorkspaceLaunch() {},
        onOpenWorkspaceDetail() {},
        onBackToWorkspaces() {},
      },
      locale,
    );
    try {
      await adminUi.do();
      const checkBtn = (btn, name, expectedWsName) => {
        assert.ok(btn, `${locale}: button ${name} exists`);
        const visible = textOf(btn).trim();
        const aria = String(btn["aria-label"] ?? "");
        assert.ok(
          aria.startsWith(visible) && aria.includes(expectedWsName),
          `${locale} ${name}: aria-label "${aria}" must start with visible label "${visible}" and contain "${expectedWsName}"`,
        );
      };

      checkBtn(adminUi.get("workspace-detail-open-btn"), "detail-open", "Alpha Lab");
      checkBtn(adminUi.get("workspace-sync-skills-btn"), "detail-sync", "Alpha Lab");
      checkBtn(adminUi.get("workspace-detail-pause-btn"), "detail-pause", "Alpha Lab");
      checkBtn(adminUi.get(`workspace-launch-${wsPrimary.workspace_id}`), "row-open-running", "Alpha Lab");
      checkBtn(adminUi.get(`workspace-launch-${wsOther.workspace_id}`), "row-open-paused", "Beta Lab");
      checkBtn(adminUi.get(`workspace-row-sync-${wsPrimary.workspace_id}`), "row-sync", "Alpha Lab");
      checkBtn(adminUi.get(`workspace-row-pause-${wsPrimary.workspace_id}`), "row-pause", "Alpha Lab");
    } finally {
      await adminUi.close();
    }
  }
});

test("AUI-5190: WorkspacesView tracks exact busy action per workspace so only the invoked action shows loading/aria-busy while concurrent commands stay disabled", async () => {
  const ws = makeWorkspace({ workspace_id: makeUuid(1), label: "Alpha Lab", state: "RUNNING" });
  const syncGate = deferred();
  const pauseGate = deferred();

  const api = {
    async listPersistentWorkspaces() {
      return [ws];
    },
    syncPersistentWorkspaceSkills() {
      return syncGate.promise;
    },
    pausePersistentWorkspace() {
      return pauseGate.promise;
    },
  };

  const ui = await renderView(
    "WorkspacesView",
    {
      api,
      context: makeAdminCtx(),
      capabilities: null,
      principal: makePrincipal(),
      refreshSignal: 0,
      selectedWorkspaceId: ws.workspace_id,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  try {
    await ui.do();

    // 1. Trigger Sync AIFM -> ONLY Sync has loading/aria-busy; Pause is disabled WITHOUT loading/aria-busy!
    await ui.do(() => ui.get("workspace-sync-skills-btn").onClick());
    const syncBtnDuringSync = ui.get("workspace-sync-skills-btn");
    const pauseBtnDuringSync = ui.get("workspace-detail-pause-btn");
    assert.equal(syncBtnDuringSync.loading, true, "Sync button shows loading during sync");
    assert.equal(pauseBtnDuringSync.loading, false, "Pause button MUST NOT show loading during sync");
    assert.equal(pauseBtnDuringSync.disabled, true, "Pause button stays disabled during sync");
    assert.ok(
      textOf(ui.get("workspace-detail-busy-notice")).includes("Synchronisation AIFM en cours"),
      "busy notice specifically names AIFM sync",
    );

    // Resolve sync
    syncGate.resolve({ status: "scheduled", synced_at: new Date().toISOString() });
    await ui.do();
    assert.equal(ui.get("workspace-sync-skills-btn").loading, false);
    assert.equal(ui.get("workspace-detail-pause-btn").disabled, false);

    // 2. Trigger Pause -> confirm dialog -> ONLY Pause has loading; Sync is disabled WITHOUT loading!
    await ui.do(() => ui.get("workspace-detail-pause-btn").onClick());
    const confirmDialog = ui.nodes.find((n) => n.dataTestId === "ws-pause-dialog");
    assert.ok(confirmDialog?.open, "pause confirmation dialog opened");
    await ui.do(() => confirmDialog.onConfirm());

    const syncBtnDuringPause = ui.get("workspace-sync-skills-btn");
    const pauseBtnDuringPause = ui.get("workspace-detail-pause-btn");
    assert.equal(pauseBtnDuringPause.loading, true, "Pause button shows loading during pause");
    assert.equal(syncBtnDuringPause.loading, false, "Sync button MUST NOT show loading during pause");
    assert.equal(syncBtnDuringPause.disabled, true, "Sync button stays disabled during pause");
    assert.ok(
      textOf(ui.get("workspace-detail-busy-notice")).includes("Mise en veille en cours"),
      "busy notice specifically names sleep/pause",
    );

    pauseGate.resolve({ ...ws, state: "PAUSED" });
    await ui.do();
  } finally {
    await ui.close();
  }
});

test("AUI-5191: clicking Show more in personal other workspaces transfers focus to first added card and announces count in persistent polite status (6, 7, and 13 other spaces)", async () => {
  const makeList = (otherCount) => [
    makeWorkspace({ workspace_id: makeUuid(1), label: "Principal", state: "RUNNING" }),
    ...Array.from({ length: otherCount }, (_, i) =>
      makeWorkspace({ workspace_id: makeUuid(i + 2), label: `Autre ${i + 1}`, state: "RUNNING" }),
    ),
  ];

  // 1. Threshold 6: no Load More button
  const ui6 = await renderView(
    "WorkspacesView",
    {
      api: { async listPersistentWorkspaces() { return makeList(6); } },
      context: makePersonalCtx(),
      capabilities: null,
      principal: makePrincipal(),
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  try {
    await ui6.do();
    assert.equal(ui6.get("personal-other-load-more"), undefined, "6 other spaces: no Show more button");
  } finally {
    await ui6.close();
  }

  // 2. Threshold 7: Show more reveals 7th card, removes button, moves focus to card index 6, and announces 7 of 7
  const ui7 = await renderView(
    "WorkspacesView",
    {
      api: { async listPersistentWorkspaces() { return makeList(7); } },
      context: makePersonalCtx(),
      capabilities: null,
      principal: makePrincipal(),
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  try {
    await ui7.do();
    assert.ok(ui7.get("personal-other-load-more"), "7 other spaces: Show more button shown");
    await ui7.do(() => ui7.get("personal-other-load-more").onClick());
    assert.equal(ui7.get("personal-other-load-more"), undefined, "Show more removed at end");
    assert.equal(
      globalThis.document.activeElement?.getAttribute?.("data-testid"),
      "personal-other-card-6",
      "focus transferred to first newly revealed card (index 6)",
    );
    const status7 = ui7.get("personal-other-status");
    assert.equal(status7["aria-live"], "polite");
    assert.ok(textOf(status7).includes("7 espaces affichés sur 7"), `expected status 7/7, got: ${textOf(status7)}`);
  } finally {
    await ui7.close();
  }

  // 3. Threshold 13 (EN): two expansions move focus to index 6 then index 12 and announce 12 of 13 then 13 of 13
  const ui13 = await renderView(
    "WorkspacesView",
    {
      api: { async listPersistentWorkspaces() { return makeList(13); } },
      context: makePersonalCtx(),
      capabilities: null,
      principal: makePrincipal(),
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "en",
  );
  try {
    await ui13.do();
    await ui13.do(() => ui13.get("personal-other-load-more").onClick());
    assert.equal(globalThis.document.activeElement?.getAttribute?.("data-testid"), "personal-other-card-6");
    assert.ok(textOf(ui13.get("personal-other-status")).includes("Showing 12 of 13 spaces"));

    await ui13.do(() => ui13.get("personal-other-load-more").onClick());
    assert.equal(ui13.get("personal-other-load-more"), undefined);
    assert.equal(globalThis.document.activeElement?.getAttribute?.("data-testid"), "personal-other-card-12");
    assert.ok(textOf(ui13.get("personal-other-status")).includes("Showing 13 of 13 spaces"));
  } finally {
    await ui13.close();
  }
});

test("AUI-5026: personal workspaces intro adapts to loading, error, Mode 2 disabled, empty unassigned, and available openable space", async () => {
  const pendingLoad = deferred();
  const uiLoading = await renderView(
    "WorkspacesView",
    {
      api: { listPersistentWorkspaces() { return pendingLoad.promise; } },
      context: makePersonalCtx(),
      capabilities: null,
      principal: makePrincipal(),
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  try {
    const loadingIntro = textOf(uiLoading.get("user-workspaces-intro"));
    assert.ok(loadingIntro.includes("Chargement"), `loading intro must be neutral (got: ${loadingIntro})`);
    assert.equal(loadingIntro.includes("Ouvrez votre espace"), false);
  } finally {
    pendingLoad.resolve([]);
    await uiLoading.close();
  }

  // Initial load error
  const uiErr = await renderView(
    "WorkspacesView",
    {
      api: { async listPersistentWorkspaces() { throw new Error("backend down"); } },
      context: makePersonalCtx(),
      capabilities: null,
      principal: makePrincipal(),
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  try {
    await uiErr.do();
    const errIntro = textOf(uiErr.get("user-workspaces-intro"));
    assert.ok(errIntro.includes("Impossible de lire"), `error intro explains read failure (got: ${errIntro})`);
    assert.equal(errIntro.includes("Ouvrez votre espace"), false);
  } finally {
    await uiErr.close();
  }

  // Empty unassigned
  const uiEmpty = await renderView(
    "WorkspacesView",
    {
      api: { async listPersistentWorkspaces() { return []; } },
      context: makePersonalCtx(),
      capabilities: null,
      aifmMode2Enabled: true,
      principal: makePrincipal(),
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  try {
    await uiEmpty.do();
    const emptyIntro = textOf(uiEmpty.get("user-workspaces-intro"));
    assert.equal(emptyIntro.includes("Ouvrez votre espace"), false, "empty unassigned must not invite opening");
    assert.ok(emptyIntro.includes("Aucun espace personnel"));
  } finally {
    await uiEmpty.close();
  }

  // Mode 2 disabled
  const uiDisabled = await renderView(
    "WorkspacesView",
    {
      api: { async listPersistentWorkspaces() { return []; } },
      context: makePersonalCtx(),
      capabilities: null,
      aifmMode2Enabled: false,
      principal: makePrincipal(),
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "en",
  );
  try {
    await uiDisabled.do();
    const disabledIntro = textOf(uiDisabled.get("user-workspaces-intro"));
    assert.equal(disabledIntro.includes("Open your secure personal workspace"), false);
    assert.ok(disabledIntro.includes("not enabled"));
  } finally {
    await uiDisabled.close();
  }

  // Available openable workspace -> preserves opening invitation
  const uiReady = await renderView(
    "WorkspacesView",
    {
      api: { async listPersistentWorkspaces() { return [makeWorkspace({ state: "RUNNING" })]; } },
      context: makePersonalCtx(),
      capabilities: null,
      principal: makePrincipal(),
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  try {
    await uiReady.do();
    assert.ok(
      textOf(uiReady.get("user-workspaces-intro")).includes("Ouvrez votre espace personnel sécurisé"),
      "openable workspace preserves opening invitation",
    );
  } finally {
    await uiReady.close();
  }
});

test("AUI-5192: WorkspacesView replaces all parenthesized plurals espace(s)/workspace(s)/restant(s) with proper singular/plural in FR and EN", async () => {
  const src = readSrc("src/views/WorkspacesView.tsx");
  assert.equal(src.includes("espace(s)"), false, "no espace(s) in WorkspacesView.tsx");
  assert.equal(src.includes("workspace(s)"), false, "no workspace(s) in WorkspacesView.tsx");
  assert.equal(src.includes("restant(s)"), false, "no restant(s) in WorkspacesView.tsx");

  for (const locale of ["fr", "en"]) {
    // 1 space in fleet: singular
    const ui1 = await renderView(
      "WorkspacesView",
      {
        api: { async listPersistentWorkspaces() { return [makeWorkspace({ workspace_id: makeUuid(1), label: "Alpha" })]; } },
        context: makeAdminCtx(),
        capabilities: null,
        principal: makePrincipal(),
        refreshSignal: 0,
        onOpenWorkspaceLaunch() {},
        onOpenWorkspaceDetail() {},
        onBackToWorkspaces() {},
      },
      locale,
    );
    try {
      await ui1.do();
      const searchInput = ui1.nodes.find((n) => n.tag === "input" && n.type === "search");
      await ui1.do(() => searchInput.onChange({ target: { value: "Alpha" } }));
      const count1 = textOf(ui1.get("workspaces-filter-count"));
      assert.equal(count1, locale === "fr" ? "1 / 1 espace" : "1 / 1 workspace");

      await ui1.do(() => searchInput.onChange({ target: { value: "ZZZ" } }));
      const empty1 = ui1.text;
      assert.ok(
        locale === "fr"
          ? empty1.includes("sur 1 espace au total")
          : empty1.includes("out of 1 workspace total"),
        `${locale}: 1-space empty search uses singular (got: ${empty1})`,
      );
    } finally {
      await ui1.close();
    }

    // 2 spaces in fleet: plural
    const ui2 = await renderView(
      "WorkspacesView",
      {
        api: {
          async listPersistentWorkspaces() {
            return [
              makeWorkspace({ workspace_id: makeUuid(1), label: "Alpha" }),
              makeWorkspace({ workspace_id: makeUuid(2), label: "Beta" }),
            ];
          },
        },
        context: makeAdminCtx(),
        capabilities: null,
        principal: makePrincipal(),
        refreshSignal: 0,
        onOpenWorkspaceLaunch() {},
        onOpenWorkspaceDetail() {},
        onBackToWorkspaces() {},
      },
      locale,
    );
    try {
      await ui2.do();
      const searchInput = ui2.nodes.find((n) => n.tag === "input" && n.type === "search");
      await ui2.do(() => searchInput.onChange({ target: { value: "Alpha" } }));
      const count2 = textOf(ui2.get("workspaces-filter-count"));
      assert.equal(count2, locale === "fr" ? "1 / 2 espaces" : "1 / 2 workspaces");

      await ui2.do(() => searchInput.onChange({ target: { value: "ZZZ" } }));
      const empty2 = ui2.text;
      assert.ok(
        locale === "fr"
          ? empty2.includes("sur 2 espaces au total")
          : empty2.includes("out of 2 workspaces total"),
        `${locale}: 2-space empty search uses plural (got: ${empty2})`,
      );
    } finally {
      await ui2.close();
    }
  }

  // Personal other workspaces: 1 restant vs 7 restants
  for (const [otherCount, expectedLabel] of [
    [7, "Afficher plus (1 restant)"],
    [13, "Afficher plus (7 restants)"],
  ]) {
    const list = [
      makeWorkspace({ workspace_id: makeUuid(1), label: "Main" }),
      ...Array.from({ length: otherCount }, (_, i) =>
        makeWorkspace({ workspace_id: makeUuid(i + 2), label: `Extra ${i + 1}` }),
      ),
    ];
    const uiP = await renderView(
      "WorkspacesView",
      {
        api: { async listPersistentWorkspaces() { return list; } },
        context: makePersonalCtx(),
        capabilities: null,
        principal: makePrincipal(),
        refreshSignal: 0,
        onOpenWorkspaceLaunch() {},
        onOpenWorkspaceDetail() {},
        onBackToWorkspaces() {},
      },
      "fr",
    );
    try {
      await uiP.do();
      assert.equal(textOf(uiP.get("personal-other-load-more")).trim(), expectedLabel);
    } finally {
      await uiP.close();
    }
  }
});
