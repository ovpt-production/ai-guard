// CLDB-063: "Open UI" on a workspace row takes a real browser safely to the workspace launch flow
// without sending a cross-origin POST form with the ticket. The view, React, the i18n and the API client
// are the product's; only the network and the browser window are replaced. The launch page runs the script the gateway serves.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { HumanApiClient } from "../src/human-api.ts";
import { HumanContractError } from "../src/human-model.ts";
import { context, identity, principal, uuid } from "./human-fixtures.mjs";
import { renderView } from "./r2-view-harness.mjs";

const gateway = (path) => new URL(`../../src/api/${path}`, import.meta.url);
const route = /UI_PROXY_EXCHANGE_TEMPLATE: &str =\s*"([^"]+)"/.exec(readFileSync(gateway("ui_proxy.rs"), "utf8"))[1]
  .replace("{workspace_id}", uuid);
const launchRoute = `/ui-proxy/workspaces/${uuid}/_auth/launch`;
const origin = "https://ws.ai-guard.example.test";
const ticket = "synthetic-ticket";

test("cldb_063_le_bouton_ouvre_la_page_de_lancement_sans_envoyer_le_ticket_au_serveur", async () => {
  const workspace = {
    workspace_id: uuid, label: "Atelier", owner_display_name: "Alice", generation: 2, state: "RUNNING",
    runtime_kind: "docker", ui_base_path: `/ui-proxy/workspaces/${uuid}`, ui_origin: origin, created_at: 1, updated_at: 1,
    resources: { cpu_millicores: 500, memory_mib: 1024, storage_gib: 10, pids_limit: 128 },
  };
  let exchange_path = route;
  let launch_path = launchRoute;
  const client = new HumanApiClient("synthetic-browser-test", { onAuthentication() {}, onContextInvalidated() {} }, async (path) =>
    Response.json(path === "/api/v1/human/identity" ? identity() : {
      schema_version: "aifm.persistent-workspace.v1",
      workspace_id: uuid, ticket, exchange_path, launch_path,
      ui_base_path: workspace.ui_base_path, expires_at: 60, generation: 2, ui_origin: origin,
    }));
  await client.identity();
  client.selectContext("context-a");
  const api = {
    resources: async () => ({ items: [] }),
    sessionTargets: async () => ({ items: [] }),
    listPersistentWorkspaces: async () => [workspace],
    issuePersistentWorkspaceUiTicket: (id) => client.issuePersistentWorkspaceUiTicket(id),
  };
  const ui = await renderView("SessionsView", { api, context: context(), principal, capabilities: null, refreshSignal: 0 }, "fr");
  const { createElement } = document;
  const submittedForms = [];
  const pushedPaths = [];
  const origHistory = window.history;
  const origDispatch = window.dispatchEvent;
  try {
    window.history = {
      pushState(_state, _title, url) {
        pushedPaths.push(String(url));
      },
    };
    window.dispatchEvent = () => true;
    document.createElement = (name) => Object.assign(createElement(name), {
      submit() { submittedForms.push(`${this.method} ${this.action} ${this.target}`); },
      remove() {},
    });
    await ui.do(() => ui.get(`pw-open-ui-${uuid}`).onClick());
    assert.deepEqual(submittedForms, [], "must never submit a cross-origin POST form with the ticket");
    assert.deepEqual(pushedPaths, [`/workspaces/${uuid}/launch`]);

    // Valid exchange_path & launch_path accepted.
    const valid = await client.issuePersistentWorkspaceUiTicket(uuid);
    assert.equal(valid.exchange_path, route);
    assert.equal(valid.launch_path, launchRoute);

    // Appended to the workspace origin, any hostile exchange_path would open another host with the ticket.
    for (const bad of [
      "@elsewhere.example.org/",
      "@elsewhere.example.org/_auth/exchange",
      `${route}?leak=1`,
      `${route}#inject`,
      "/ui-proxy/workspaces/../../other/_auth/exchange",
      `/ui-proxy/workspaces/${uuid}/other`,
    ]) {
      exchange_path = bad;
      await assert.rejects(
        () => client.issuePersistentWorkspaceUiTicket(uuid),
        HumanContractError,
        `bad exchange_path accepted: ${bad}`,
      );
    }
    exchange_path = route;
    for (const bad of [
      "@elsewhere.example.org/_auth/launch",
      `${launchRoute}?leak=1`,
      `${launchRoute}#inject`,
      "/ui-proxy/workspaces/../../other/_auth/launch",
      `/ui-proxy/workspaces/${uuid}/other`,
    ]) {
      launch_path = bad;
      await assert.rejects(
        () => client.issuePersistentWorkspaceUiTicket(uuid),
        HumanContractError,
        `bad launch_path accepted: ${bad}`,
      );
    }
  } finally {
    if (origHistory === undefined) delete window.history;
    else window.history = origHistory;
    if (origDispatch === undefined) delete window.dispatchEvent;
    else window.dispatchEvent = origDispatch;
    document.createElement = createElement;
    await ui.close();
    client.close();
  }
});

/** Runs the script of the page served by the gateway in a synthetic tab. A reply is an HTTP status, or 0 when the network fails. */
function launch({ hash = `#ticket=${ticket}`, language = "fr-FR", replies = [] } = {}) {
  assert.ok(existsSync(gateway("ui_proxy/launch.rs")), "la passerelle ne sert aucune page de lancement");
  const script = /const SCRIPT: &str = r#"([\s\S]*?)"#;/.exec(readFileSync(gateway("ui_proxy/launch.rs"), "utf8"))[1];
  const tab = { address: route + hash, sent: [], opened: null, title: {}, text: {}, open: {} };
  runInNewContext(script, { URLSearchParams, navigator: { language }, document: { documentElement: {}, getElementById: (id) => tab[id] },
    history: { replaceState: (_state, _title, url) => { tab.address = url; } },
    location: { hash, pathname: route, replace: (url) => { tab.opened = new URL(url, origin + route).href; } },
    fetch: async (url, { method, headers, body }) => {
      tab.sent.push([method, url, headers["content-type"], JSON.parse(body)]);
      const status = replies.shift();
      if (!status) throw new TypeError("Failed to fetch");
      return { status };
    } });
  tab.click = async () => { tab.open.onclick(); await setImmediate(); };
  return tab;
}

test("cldb_063_rien_ne_part_avant_le_clic_et_le_ticket_quitte_l_adresse", async () => {
  const tab = launch({ replies: [200] });
  await setImmediate();
  assert.equal(tab.address, route);
  assert.deepEqual([tab.sent, tab.open.hidden, tab.opened], [[], false, null]);
  await tab.click();
  assert.deepEqual(tab.sent, [["POST", route, "application/json", { ticket }]]);
  assert.equal(tab.opened, `${origin}/ui-proxy/workspaces/${uuid}/`);
});

test("cldb_063_un_lien_perime_ou_incomplet_renvoie_vers_la_console_dans_la_langue_du_navigateur", async () => {
  for (const [language, expected] of [["fr-CA", /console/], ["en-GB", /from your console/]]) {
    const stale = launch({ language, replies: [401] });
    await stale.click();
    for (const tab of [stale, launch({ language, hash: "" })]) {
      assert.match(tab.text.textContent, expected);
      assert.deepEqual([tab.open.hidden, tab.opened], [true, null]);
    }
  }
});

test("cldb_063_une_panne_laisse_reessayer", async () => {
  // Network failure, rate limit (429) and unavailable store (503) leave the ticket unused.
  const tab = launch({ replies: [0, 429, 503, 200] });
  for (let attempt = 0; attempt < 3; attempt++) {
    await tab.click();
    assert.match(tab.text.textContent, /Réessayez/);
    assert.deepEqual([tab.open.hidden, tab.open.disabled, tab.opened], [false, false, null]);
  }
  await tab.click();
  assert.equal(tab.opened, `${origin}/ui-proxy/workspaces/${uuid}/`);
});
