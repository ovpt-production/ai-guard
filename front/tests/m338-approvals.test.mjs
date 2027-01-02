import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { compileFunction } from "node:vm";
import { HumanApiClient } from "../src/human-api.ts";
import { identity } from "./human-fixtures.mjs";

// Exercise the view's own non-JSX callbacks, including the real client decoder.
// No bundler, DOM, Playwright, provider or external connection is involved.
const view = readFileSync(new URL("../src/views/ApprovalsView.tsx", import.meta.url), "utf8");

function callback(name, dependencies) {
  const opening = "const " + name + " = useCallback(";
  const start = view.indexOf(opening);
  const end = view.indexOf("\n    [", start);
  assert.ok(start >= 0 && end > start, "Cannot locate callback " + name);
  const body = view.slice(start + opening.length, end).trim().replace(/,$/, "");
  const js = stripTypeScriptTypes("const invoke = " + body + ";");
  return compileFunction(js + "\nreturn invoke;", Object.keys(dependencies))(...Object.values(dependencies));
}

for (const [name, args, failure] of [
  ["handleBatchDecide", ["approve", ["pending-1"], "Reviewed by team"], "already_decided_or_expired"],
  ["handleQuickTempAllowEgress", [{ attempt_id: "pending-1", destination: "example.invalid" }, 10], "audit_write_failed"],
  ["handleSuiteDecideAndNext", [{ id: "pending-1", kind: "approval" }, "reject"], "not_found"],
]) {
  test("M338-AIG-001 | " + name + " must not announce resolution when every item failed", async (t) => {
    const effects = [];
    let writes = 0;
    const api = new HumanApiClient("fixture", {onAuthentication() {}, onContextInvalidated() {}},
      async (path, options) => {
        if (path === "/api/v1/human/identity") return Response.json(identity());
        assert.equal(path, "/api/v1/human/approvals/batch-decide");
        assert.equal(options.method, "POST");
        const request = JSON.parse(options.body);
        assert.deepEqual(request.ids, ["pending-1"]);
        writes++;
        return Response.json({
          version: 1, batch_id: "batch-1", decision: request.decision,
          decided_at: "2027-01-01T00:00:00Z", succeeded: [],
          failed: [{ id: "pending-1", error: failure }],
          batch_audit_event_id: "event-1", batch_audit_hash: "0".repeat(64),
        });
      });
    t.after(() => api.close());
    await api.identity();
    api.selectContext("context-a");
    const invoke = callback(name, {
      api, batchBusy: false, suiteBusyId: null, egressPending: [],
      setBatchBusy() {}, setSelectedIds() {}, setBatchReason() {},
      setSuiteBusyId() {}, setSuiteActiveIdx() {},
      loadRef: { current: async () => {} }, loadUnifiedQueues: async () => {},
      t: (key) => key,
      toast: { success(key) { effects.push("success/" + key); }, error() {}, warning() {} },
      onSuiteResolved(reason) { effects.push("resolved/" + reason); },
    });
    await invoke(...args);
    assert.equal(writes, 1, "The receipt must reach the callback");
    assert.deepEqual(effects, [], "No business success when all selected items failed");
  });
}
