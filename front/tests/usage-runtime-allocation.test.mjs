import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseUsagePage } from "../src/admin-model.ts";
import { HumanContractError } from "../src/human-model.ts";
import { context, workerOperations } from "./human-fixtures.mjs";
import { quotaBody } from "./admin-fixtures.mjs";
import { renderView, textOf } from "./r2-view-harness.mjs";

// HumanUsagePageV1 serialized with the two RuntimeKindV1 variants. The pages
// describe the same 1.500000001 s interval at 1250 mCPU and 3 GiB.
const [podman, docker] = JSON.parse(readFileSync(new URL("./usage-runtime-pages.json", import.meta.url), "utf8"));
const expected = { contextId: "c".repeat(64), authorizationVersion: "a".repeat(64) };
const read = page => parseUsagePage(page, expected, 50);

for (const [source, engine] of [[podman, "Podman"], [docker, "Docker"]]) {
  for (const locale of ["fr", "en"]) {
    test("terminal allocation shows the measured runtime and exact products, " + engine + " " + locale, async t => {
      const ctx = { ...context(expected.contextId, "administration"), operations: workerOperations() };
      let decoded;
      const api = {
        quota: async () => quotaBody(ctx.id),
        usage: async (_cursor, _signal, limit) => {
          decoded = parseUsagePage(source, expected, limit);
          return decoded;
        },
      };
      const ui = await renderView("UsageView", { api, context: ctx, refreshSignal: 0 }, locale);
      t.after(() => ui.close());
      const tdNodes = ui.nodes.filter(n => n.tag === "td");
      const cells = tdNodes.map(n => textOf(n));
      const fr = locale === "fr";
      // AUI-3390 + HORS-217: CPU cell renders exact BigInt vCPU·s with exact mCPU·s in title.
      assert.deepEqual(cells.slice(0, 5), fr
        ? ["Exécution #1", engine, "1,500000001 s", "1,87500000125 vCPU·s", "4,5 Gio·s"]
        : ["Run #1", engine, "1.500000001 s", "1.87500000125 vCPU·s", "4.5 GiB·s"],
      "the terminal allocation must display the measured runtime and products");
      assert.equal(
        tdNodes[3]?.title,
        fr ? "1\u202f875,00000125 mCPU·s" : "1,875.00000125 mCPU·s",
        "the CPU cell tooltip must retain exact mCPU·s precision",
      );
      const attemptLabel = fr ? "Identifiant de tentative" : "Attempt ID";
      const workerLabel = fr ? "Identifiant d’exécution (worker)" : "Worker ID";
      const details = ui.nodes.find(n => n.entries?.some(e => e.label === attemptLabel));
      const facts = Object.fromEntries(details.entries.map(e => [e.label, e.value]));
      assert.equal(facts[attemptLabel], source.items[0].attempt_id);
      assert.equal(facts[workerLabel], source.items[0].worker_id);
      assert.equal(facts[fr ? "Durée (ns)" : "Duration (ns)"], "1500000001");
      assert.equal(facts["CPU (mCPU·ns)"], "1875000001250");
      assert.equal(facts[fr ? "Mémoire (octet·ns)" : "Memory (byte·ns)"], "4831838211221225472");
      assert.deepEqual(decoded.items, source.items);
    });
  }
}

test("terminal allocation rejects a different source or method before rendering its rows", () => {
  assert.equal(read(podman).items.length, 1);
  assert.throws(() => read({ ...podman, source: "tenant_worker_reservations" }), HumanContractError);
  assert.throws(() => read({ ...podman, method_version: 2 }), HumanContractError);
});

test("terminal allocation never accepts a partial or misattributed second measurement", () => {
  const second = {
    ...docker.items[0],
    attempt_id: "00000000-0000-4000-8000-000000000011",
    worker_id: "00000000-0000-4000-8000-000000000012",
    terminal_observation_id: "00000000-0000-4000-8000-000000000013",
  };
  const page = changes => ({ ...podman, items: [podman.items[0], { ...second, ...changes }] });
  assert.deepEqual(read(page({})).items, [podman.items[0], second]);
  assert.equal(BigInt(Number(second.memory_byte_nanoseconds)), BigInt(second.memory_byte_nanoseconds));
  for (const [field, value] of [
    ["started_at", null], ["attempt_id", null], ["worker_id", null], ["terminal_observation_id", null],
    ["method_version", 2], ["cpu_millicore_nanoseconds", 1875000001250], ["memory_byte_nanoseconds", Number(second.memory_byte_nanoseconds)],
  ]) {
    assert.throws(() => read(page({ [field]: value })), HumanContractError, "invalid second measurement: " + field);
  }
  assert.deepEqual(read(page({})).items, [podman.items[0], second]);
});
