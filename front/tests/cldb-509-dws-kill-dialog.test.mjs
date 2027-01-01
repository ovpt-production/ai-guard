import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { catalogue, context, principal, resource, secondUuid, uuid } from "./human-fixtures.mjs";
import { createTestI18n } from "./i18n-test-helper.mjs";

const source = new URL("../src/views/SessionsView.tsx", import.meta.url);
const require = createRequire(source);
const { outputText } = ts.transpileModule(readFileSync(source, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
});
const load = compileFunction(outputText, ["exports", "require"]);

function collectText(node, out = []) {
  if (node == null || typeof node === "boolean") return out;
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectText(item, out);
    return out;
  }
  if (typeof node === "object" && node.props) {
    collectText(node.props.children, out);
  }
  return out;
}

async function openDataWorkspaceKillDialog(locale) {
  const slots = [];
  const effects = [];
  let cursor;
  let tree;

  function useState(initial) {
    const i = cursor++;
    if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
    return [slots[i], value => { slots[i] = typeof value === "function" ? value(slots[i]) : value; }];
  }
  function useMemo(make, deps) {
    const i = cursor++;
    const prev = slots[i];
    if (!prev || deps.some((d, j) => d !== prev.deps[j])) slots[i] = { deps, value: make(prev?.value) };
    return slots[i].value;
  }
  const hooks = {
    useState,
    useMemo,
    useRef: current => useMemo(() => ({ current }), []),
    useCallback: (fn, deps) => useMemo(() => fn, deps),
    useEffect: (fn, deps) => useMemo(prev => {
      const effect = {};
      effects.push(() => {
        prev?.cleanup?.();
        effect.cleanup = fn();
      });
      return effect;
    }, deps),
  };

  const view = {};
  const i18n = createTestI18n(locale);
  load(view, name => {
    if (name === "react") return hooks;
    if (name.endsWith(".tsx")) return { useI18n: () => i18n, useToast: () => ({ success() {}, error() {} }) };
    return require(name);
  });

  const wsId = "33333333-3333-4333-8333-333333333333";
  const api = {
    resources: async () => ({ items: [resource(uuid), resource(secondUuid)] }),
    sessionTargets: async () => ({ items: [] }),
    listPersistentWorkspaces: async () => ([{
      workspace_id: "pw-1",
      label: "Atelier Finance",
      owner_display_name: "Alice",
      runtime_kind: "kubernetes",
      state: "RUNNING",
      generation: 1,
      updated_at: 1700000000,
      resources: { cpus_millicores: 500, memory_mb: 512, disk_mb: 1024 },
      data_workspace_id: wsId,
      data_workspace_slug: "finance",
    }]),
    sessionConversation: async id => ({ session_id: id, input_epoch: 1, status: "active", messages: [] }),
  };

  const allowed = ["granted", "own_and_shared", "available"];
  const operations = catalogue({ session_message_send: allowed, session_launch_prepare: allowed, session_launch: allowed });
  const baseCtx = context();
  const effectiveCtx = {
    ...baseCtx,
    mode: "administration",
    capabilities: [...baseCtx.capabilities, "stop_session", "manage_memberships"],
    operations,
  };

  function render() {
    cursor = 0;
    tree = view.SessionsView({
      api,
      context: effectiveCtx,
      capabilities: { features: { persistent_sessions_enabled: false } },
      principal,
      refreshSignal: 0,
    });
    for (const effect of effects.splice(0)) effect();
  }

  function find(id, node) {
    if (!node || typeof node !== "object") return;
    if (node.key === id || node.props?.["data-testid"] === id || node.props?.dataTestId === id) return node;
    for (const child of [node.props?.children].flat(Infinity)) {
      const match = find(id, child);
      if (match) return match;
    }
  }

  render();
  await setImmediate();
  render();
  await setImmediate();
  render();

  const filterBtn = find("pw-ws-filter-finance", tree);
  assert.ok(filterBtn, "data workspace filter chip must be rendered");
  filterBtn.props.onClick();
  render();

  const killBtn = find("pw-data-workspace-kill-switch-btn", tree);
  assert.ok(killBtn, "data workspace emergency stop button must be rendered for admin");
  killBtn.props.onClick();
  render();

  const dialog = find("dws-kill-dialog", tree);
  assert.ok(dialog, "dws-kill-dialog must exist");
  assert.equal(dialog.props.open, true, "dws-kill-dialog must open on click");
  return dialog;
}

test("cldb_509_avertit_en_francais_que_l_arret_d_urgence_d_un_workspace_est_definitif", async () => {
  const dialog = await openDataWorkspaceKillDialog("fr");
  const body = String(dialog.props.body ?? "");
  const childrenText = collectText(dialog.props.children).join(" ");

  assert.match(
    body,
    /définitive|définitif|irréversible/i,
    `Le dialogue d'arrêt d'urgence FR doit avertir du caractère définitif/irréversible : "${body}"`,
  );
  assert.match(
    body,
    /aucun nouvel (?:atelier|espace)|ne pourra plus/i,
    `Le dialogue FR doit préciser qu'aucune nouvelle exécution ne sera plus possible : "${body}"`,
  );
  assert.match(
    childrenText,
    /ne permet pas de remettre ce(?:t espace| workspace) en service/i,
    `La case des volumes FR doit préciser que conserver les volumes ne permet pas de reprendre le service : "${childrenText}"`,
  );
});

test("cldb_509_warns_in_english_that_workspace_emergency_stop_is_permanent", async () => {
  const dialog = await openDataWorkspaceKillDialog("en");
  const body = String(dialog.props.body ?? "");
  const childrenText = collectText(dialog.props.children).join(" ");

  assert.match(
    body,
    /permanent|irreversible/i,
    `EN emergency stop dialog must warn that the stop is permanent/irreversible: "${body}"`,
  );
  assert.match(
    body,
    /no new workspace|will be allowed/i,
    `EN dialog must state no new workspace/mission/agent action will be allowed afterwards: "${body}"`,
  );
  assert.match(
    childrenText,
    /does not allow re-enabling this workspace/i,
    `EN volumes checkbox must clarify keeping volumes does not re-enable the workspace: "${childrenText}"`,
  );
});
