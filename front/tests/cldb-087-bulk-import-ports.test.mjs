// CLDB-087: the bulk import of the network policy wizard refuses a port it cannot use, like the single-entry form, instead
// of authorizing 443, which nobody asked for. Real wizard, i18n and API client; only the network is replaced.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HumanApiClient } from "../src/human-api.ts";
import { catalogue, context, identity, secondUuid, tenantScope, uuid } from "./human-fixtures.mjs";
import { collect, shallowView, textOf } from "./r2-view-harness.mjs";

const at = "2026-12-24T10:00:00Z";
const sha = "a".repeat(64);
const admin = { ...context("context-admin", "administration"),
  operations: catalogue({ egress_policies_read: tenantScope, egress_grant_approve: tenantScope }) };

/** Pastes `text` into the bulk import, runs the simulation and, with `confirm`, applies the rule. Returns what the control received. */
async function importText(text, { locale = "fr", confirm = false } = {}) {
  const sent = { simulated: [], authorized: [] };
  // Like the control, this one accepts any exact DNS name on a port from 1 to 65535, and 443 is one of them.
  const client = new HumanApiClient("synthetic-browser-test", { onAuthentication() {}, onContextInvalidated() {} }, async (path, options) => {
    if (path === "/api/v1/human/identity") return Response.json({ ...identity(), contexts: [admin] });
    const body = JSON.parse(options.body);
    if (path === "/api/v1/human/policy/simulate") {
      sent.simulated = body.destinations.map((d) => `${d.host}:${d.port}`);
      return Response.json({ version: 1, kind: body.kind, dry_run: true, valid: true, evaluated_at: at, verdict: "allow", reason_code: "ok",
        summary_fr: "ok", summary_en: "ok", checks: [], conflicts: [], normalized_destinations: body.destinations,
        read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: at } });
    }
    if (path === "/api/v1/egress/policies/inspect") {
      return Response.json({ version: 1, schema_version: 16, scope: { tenant_id: "tenant-a", control_namespace_uuid: uuid },
        selector: body.selector, head: { presence: "absent" }, tenant_ceiling: { status: "not_applicable" },
        session_resource: "not_applicable", observed_at: at, coverage: "policy_registry_metadata", historical: true });
    }
    assert.equal(path, "/api/v1/egress/policies/replace");
    sent.authorized = body.policy.destinations.map((d) => `${d.name}:${d.port}`);
    return Response.json({ version: 1, operation_id: body.operation_id, action: "replace", selector: body.selector, revision: 1,
      policy_digest: sha, before_epoch: 0, after_epoch: 1, state: "active", event_id: secondUuid, event_seq: 1, event_hash: sha,
      received_at: at });
  });
  const wizard = shallowView("components/EgressPolicyWizardModal", "EgressPolicyWizardModal", { open: true, onClose() {}, api: client,
    capabilities: null, existingPolicies: [], availableSessions: [], onCommitted() {} }, locale);
  const find = (id) => {
    const nodes = wizard.render();
    return [...nodes, ...nodes.flatMap((n) => collect(n.footer))].find((n) => n["data-testid"] === id);
  };
  const press = async (id) => {
    const button = find(id);
    assert.ok(button && !button.disabled, `${id} can be pressed`);
    button.onClick();
    for (let turn = 0; turn < 200 && find(id)?.loading; turn++) await wizard.settle();
  };
  try {
    await client.identity();
    client.selectContext("context-admin");
    wizard.render();
    await press("egress-wizard-bulk-toggle");
    find("egress-wizard-bulk-input").onChange({ target: { value: text } });
    await press("egress-wizard-bulk-apply");
    const alert = textOf(find("egress-wizard-inline-error")?.children);
    await press("egress-wizard-simulate-btn");
    if (confirm) {
      await press("egress-wizard-next-btn");
      await press("egress-wizard-confirm-btn");
    }
    return { alert, ...sent };
  } finally {
    wizard.close();
    client.close();
  }
}

test("cldb_087_une_faute_de_port_ne_cree_pas_une_autorisation_443", async () => {
  const { alert, authorized } = await importText("api.github.com:443\ndb.example.com:70000", { confirm: true });
  assert.deepEqual(authorized, ["api.github.com:443"], `la règle créée autorise ${authorized.join(" et ")}`);
  assert.match(alert, /^1 ajoutée(?:\(s\))?[ ,·]+1 ignorée(?:\(s\))?.*db\.example\.com:70000 \(Port invalide/);
});

for (const text of ["db.example.com:0", "https://db.example.com:99999/x", "[2001:4860:4860::8888]:5432x", "[2001:4860:4860::8888]/64",
  "[2001:4860:4860::8888]:", ...[70000, 0, "5432/tcp"].map((port) => JSON.stringify([{ host: "db.example.com", port }])),
  JSON.stringify({ destinations: [{ host: "db.example.com", port: 443.5 }] })]) {
  test(`cldb_087_un_port_inutilisable_est_refuse_comme_a_la_saisie_unitaire : ${text}`, async () => {
    const { alert, simulated } = await importText(text);
    assert.deepEqual(simulated, [], `« ${text} » part au contrôle comme ${simulated.join(", ")}`);
    assert.match(alert, /Port invalide : saisissez un entier compris entre 1 et 65535/);
  });
}

test("cldb_087_le_refus_est_traduit_dans_l_interface_anglaise", async () => {
  const { alert, simulated } = await importText("db.example.com:70000", { locale: "en" });
  assert.deepEqual(simulated, [], `sent to the control as ${simulated.join(", ")}`);
  assert.match(alert, /db\.example\.com:70000 \(Invalid port: enter an integer between 1 and 65535/);
});

test("cldb_087_les_ecritures_annoncees_gardent_leur_port", async () => {
  const lines = await importText(["db.example.com:5432  # base", "api.github.com", "http://www.example.org/x", "https://www.example.org:8443/x",
    "min.example.com:1, max.example.com:65535", "[2001:4860:4860::8888]", "[2001:4860:4860::8844]:853"].join("\n"));
  assert.deepEqual(lines.simulated, ["db.example.com:5432", "api.github.com:443", "www.example.org:80", "www.example.org:8443",
    "min.example.com:1", "max.example.com:65535", "2001:4860:4860::8888:443", "2001:4860:4860::8844:853"]);
  // The file written by « Exporter en JSON » (EgressView), then a list written by hand.
  const exported = await importText(JSON.stringify({ schema: "ai-guard.egress-policy.export.v1", scope: "tenant", revision: 3, status: "active",
    exported_at: at, destinations: [{ host: "db.example.com", port: 5432, protocol: "tcp" }, { host: "api.github.com", port: 443, protocol: "https" }] }));
  assert.deepEqual(exported.simulated, ["db.example.com:5432", "api.github.com:443"]);
  const byHand = await importText(JSON.stringify([{ host: "a.example.com" }, { name: "b.example.com", port: null },
    { host: "c.example.com", port: "8443" }, "d.example.com:9000"]));
  assert.deepEqual(byHand.simulated, ["a.example.com:443", "b.example.com:443", "c.example.com:8443", "d.example.com:9000"]);
  assert.deepEqual([lines.alert, exported.alert, byHand.alert], ["", "", ""]);
});
