import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { compileFunction } from "node:vm";
import { HumanApiClient } from "../src/human-api.ts";
import { HumanContractError } from "../src/human-model.ts";
import { slugifyWorkspaceName } from "../src/m321-suite-model.ts";
import { identity } from "./human-fixtures.mjs";

test("M338-AIG-002 | derived workspace slugs must retain an alphanumeric end after truncation", () => {
  // valid_slug in src/api/human/m321_suite.rs rejects a trailing separator.
  const slug = slugifyWorkspaceName("é".repeat(61) + " finance");
  assert.match(slug, /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/);
});

test("M338-AIG-003 | fallback for environments without randomUUID must still produce a UUID", () => {
  const src = readFileSync(new URL("../src/components/SuiteProvisionWizardModal.tsx", import.meta.url), "utf8");
  const definition = src.match(/function makeIdempotencyKey\(\)[\s\S]*?\n\}/);
  assert.ok(definition);
  const makeKey = compileFunction(stripTypeScriptTypes(definition[0]) + "\nreturn makeIdempotencyKey;", ["crypto"])({
    getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
  });
  const a = makeKey();
  assert.match(a, /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);
  assert.notEqual(a, makeKey());
});

const form = {
  slug: "equipe-rh", display_name: "Équipe RH", idp_group: "/ovpt/ws/equipe-rh/member",
  security_profile: "strict", apps: ["ai-guard"], idempotency_key: "11111111-1111-4111-8111-111111111111",
};
const receipt = {
  version: 1, receipt_id: "prov_1", idempotency_key: form.idempotency_key, slug: form.slug,
  display_name: form.display_name, idp_group: form.idp_group, security_profile: form.security_profile,
  replayed: true, results: [{ app: "ai-guard", status: "created", resource_id: "ws-policy:equipe-rh" }],
  audited_at: "2027-01-01T00:00:00Z", audit_event_id: "event-1", audit_hash: "0".repeat(64),
};

for (const [label, change] of [
  ["missing per-application results", { results: undefined }],
  ["replayed workspace with a different slug", { slug: "autre" }],
  ["receipt for a different idempotency key", { idempotency_key: "22222222-2222-4222-8222-222222222222" }],
]) {
  test("M338-AIG-004 | reject a provisioning receipt with " + label, async (t) => {
    let calls = 0;
    const api = new HumanApiClient("fixture", { onAuthentication() {}, onContextInvalidated() {} },
      async (path, options) => {
        if (path === "/api/v1/human/identity") return Response.json(identity());
        assert.equal(path, "/api/v1/human/suite/provision-workspace");
        assert.equal(options.method, "POST");
        assert.deepEqual(JSON.parse(options.body), form);
        return Response.json(++calls === 1 ? receipt : { ...receipt, ...change });
      });
    t.after(() => api.close());
    await api.identity();
    api.selectContext("context-a");
    assert.deepEqual(await api.suiteProvisionWorkspace(form), receipt);
    await assert.rejects(api.suiteProvisionWorkspace(form), HumanContractError);
  });
}
