import assert from "node:assert/strict";
import { test } from "node:test";
import { sortWorkers } from "../src/supervision-model.ts";
import { parseHumanWorkerPage } from "../src/human-model.ts";
import { fleetWorker, observation, workerId, workersPage } from "./supervision-fixtures.mjs";

function* orders(items) {
  if (!items.length) return yield [];
  for (const [i, head] of items.entries()) {
    const rest = items.filter((_, n) => n !== i);
    for (const tail of orders(rest)) yield [head, ...tail];
  }
}

const completed = (n, nanoseconds) => fleetWorker(n, {
  state: "terminal",
  quota_held: false,
  last_observation: observation(15, { observed_at: `2026-10-29T10:15:00.${nanoseconds}Z` }),
});
const workers = parseHumanWorkerPage(workersPage([
  completed(1, "123456788"),
  completed(2, "123456789"),
  completed(3, "123456789"),
  fleetWorker(4, { state: "in_doubt" }),
  fleetWorker(5, { state: "reserved" }),
  fleetWorker(6, { state: "reserved" }),
])).items;
const canonical = new Map(workers.map((item) => [item.worker_id, item]));

for (const [mode, expected] of [
  ["observation", [2, 3, 1, 4, 5, 6]],
  ["activity", [5, 6, 4, 2, 3, 1]],
  ["identifier", [1, 2, 3, 4, 5, 6]],
]) {
  test(`Fenêtre de six workers, ordre ${mode} indépendant des 720 permutations`, () => {
    const target = expected.map((id) => workerId(id));
    const seen = new Set();
    for (const input of orders(workers)) {
      const ids = input.map((item) => item.worker_id);
      seen.add(ids.join(","));
      const actual = sortWorkers(Object.freeze(input), mode);
      assert.notEqual(actual, input);
      assert.deepEqual(actual.map((item) => item.worker_id), target, mode + " doit départager la fenêtre entière");
      for (const row of actual) assert.equal(row, canonical.get(row.worker_id));
      assert.deepEqual(input.map((item) => item.worker_id), ids);
    }
    assert.equal(seen.size, 720);
    assert.deepEqual(sortWorkers([], mode), []);
  });
}
