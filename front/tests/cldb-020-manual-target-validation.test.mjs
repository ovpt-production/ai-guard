// CLDB-020: a reference typed by hand in Sessions is checked before anything leaves the browser, and the form names
// the wrong field. Real view, React scheduler, i18n and API client; only the network is replaced.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HumanApiClient } from "../src/human-api.ts";
import { catalogue, context, identity, principal, uuid } from "./human-fixtures.mjs";
import { localization, renderView } from "./r2-view-harness.mjs";

const allowed = ["granted", "own_and_shared", "available"];
const personal = { ...context(), operations: catalogue({ session_launch_prepare: allowed, session_launch: allowed }) };
const expected = {
  fr: { target: /identifiant opaque \(UUID\)/, revision: /entier positif/ },
  en: { target: /opaque identifier \(UUID\)/, revision: /positive integer/ },
};

/** Types each reference in turn, presses Prepare after each one, then returns the last alert and the revisions sent to the control. */
async function prepare(locale, ...references) {
  const sent = [];
  const client = new HumanApiClient("synthetic-browser-test", { onAuthentication() {}, onContextInvalidated() {} }, async (path, options) => {
    if (path === "/api/v1/human/identity") return Response.json({ ...identity(), contexts: [personal] });
    const body = JSON.parse(options.body);
    sent.push(body.expected_target_revision);
    return Response.json({ version: 1, operation_id: body.operation_id, preparation_id: "prep-1", launch_target_id: body.launch_target_id,
      target_revision: body.expected_target_revision, input_hash: "a".repeat(64), expires_at: body.expires_at, audit_seq: 12,
      audit_hash: "b".repeat(64), replayed: false });
  });
  await client.identity();
  client.selectContext("context-a");
  const empty = async () => ({ items: [], next_cursor: null, has_more: false });
  const api = { resources: empty, sessionTargets: empty, listPersistentWorkspaces: async () => [],
    sessionPrepare: request => client.sessionPrepare(request) };
  const ui = await renderView("SessionsView", { api, context: personal, principal, capabilities: null, refreshSignal: 0 }, locale);
  const label = localization(locale).t;
  const type = (key, value) => ui.do(() => ui.nodes.find(n => n["aria-label"] === label(key)).onChange({ target: { value } }));
  try {
    await ui.do(() => ui.get("session-advanced-toggle").onClick());
    for (const [target, revision] of references) {
      await type("targetUuidPlaceholder", target);
      await type("revisionLabel", revision);
      await ui.do(() => ui.get("session-prepare-btn").onClick());
      for (let turn = 0; ui.get("session-prepare-btn")?.loading; turn++) {
        assert.ok(turn < 1000, "le bouton Préparer reste bloqué en attente");
        await ui.do();
      }
    }
    const alert = ui.nodes.filter(n => n.role === "alert").map(n => n.children).join(" | ");
    return { sent, alert, prepared: Boolean(ui.get("session-launch-btn")) };
  } finally { await ui.close(); client.close(); }
}

for (const locale of ["fr", "en"]) {
  test(`cldb_020_un_identifiant_mal_forme_est_nomme_au_lieu_d_une_panne (${locale})`, async () => {
    for (const typed of ["atelier-boreal", "0000000a-0000-4000-8000-00000000000", "0000000A-0000-4000-8000-00000000000B", "00000000-0000-0000-0000-000000000000"]) {
      const { sent, alert } = await prepare(locale, [typed, "9"]);
      assert.deepEqual(sent, []);
      assert.match(alert, expected[locale].target, `identifiant « ${typed} » : l’écran répond « ${alert} »`);
    }
  });

  test(`cldb_020_une_revision_mal_formee_est_nommee_sans_message_du_moteur (${locale})`, async () => {
    for (const typed of ["1e3", "9.0", "neuf", "0", "9223372036854775808"]) {
      const { sent, alert } = await prepare(locale, [uuid, typed]);
      assert.deepEqual(sent, []);
      assert.match(alert, expected[locale].revision, `révision « ${typed} » : l’écran répond « ${alert} »`);
    }
  });
}

test("cldb_020_les_deux_champs_faux_sont_signales_ensemble", async () => {
  const { alert } = await prepare("fr", ["atelier-boreal", "neuf"]);
  assert.match(alert, expected.fr.target, `l’écran répond « ${alert} »`);
  assert.match(alert, expected.fr.revision, `l’écran répond « ${alert} »`);
});

test("cldb_020_une_revision_refusee_par_le_modele_ne_part_pas_convertie", async () => {
  const { sent, alert } = await prepare("fr", [uuid, "0x10"]);
  assert.deepEqual(sent, [], `« 0x10 » est partie au contrôle comme révision ${sent}`);
  assert.match(alert, expected.fr.revision);
});

const accepted = { sent: [9], alert: "", prepared: true };
test("cldb_020_une_reference_exacte_part_telle_quelle", async () => {
  assert.deepEqual(await prepare("fr", [uuid, "9"]), accepted);
});

test("cldb_020_la_faute_corrigee_la_demande_part_une_seule_fois", async () => {
  assert.deepEqual(await prepare("fr", ["atelier-boreal", "9"], [uuid, "neuf"], [uuid, "9"]), accepted);
});
