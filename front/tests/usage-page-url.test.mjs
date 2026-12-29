import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { parseUsagePage } from "../src/admin-model.ts";
import { context, workerOperations } from "./human-fixtures.mjs";
import { quotaBody } from "./admin-fixtures.mjs";
import { shallowView, textOf } from "./r2-view-harness.mjs";

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const cursor = "a".repeat(32);
const totals = [1, 2].map(n => ({
  attempt_id: id(n), worker_id: id(n + 10), terminal_observation_id: id(n + 20),
  started_at: "2026-11-21T11:00:00.000000000Z",
  finished_at: "2026-11-21T11:00:0" + n + ".000000000Z",
  duration_ns: String(n * 1_000_000_000),
  cpu_millicore_nanoseconds: String(n * 2_000_000_000_000),
  memory_byte_nanoseconds: String(BigInt(n) * 1_073_741_824_000_000_000n),
  method_version: 1, billable: false,
  source: { authority_id: id(51), runtime_kind: "podman", container_id: String(n).repeat(64),
    spec_hash: "e".repeat(64), provenance: "observed" },
}));

const initialWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
afterEach(() => {
  if (initialWindow) Object.defineProperty(globalThis, "window", initialWindow);
  else delete globalThis.window;
});

async function mount(t, address, navigation, { failFirst = false, readOnly = false, historyState = null } = {}) {
  const location = new URL(address, "file:///usage");
  globalThis.window = {
    location,
    history: {
      state: historyState,
      replaceState(state, _title, url) {
        this.state = state;
        location.href = new URL(url, location).href;
      },
      pushState(state, title, url) { this.replaceState(state, title, url); },
    },
  };
  const ctx = { ...context("c".repeat(64), "administration"), operations: workerOperations() };
  const reads = [];
  const api = {
    quota: async () => quotaBody(ctx.id),
    usage: async (start, _signal, limit) => {
      reads.push([start, limit]);
      if (failFirst && reads.length === 1) throw new Error("interrupted");
      const first = start === null ? 0 : 1;
      const more = first + limit < totals.length;
      const at = "2026-11-21T12:00:00.000000000Z";
      return parseUsagePage({
        version: 1, context_id: ctx.id, authorization_version: ctx.authorization_version,
        source: "tenant_terminal_allocations", method_version: 1, billable: false, evaluated_at: at,
        items: totals.slice(first, first + limit), has_more: more, next_cursor: more ? cursor : null,
        read_receipt: { request_id: id(31), audit_event_id: id(32), received_at: at },
      }, { contextId: ctx.id, authorizationVersion: ctx.authorization_version }, limit);
    },
  };
  const props = {
    context: ctx, refreshSignal: 0, api, navigation,
    onNavigationChange: navigation && !readOnly ? next => { props.navigation = next; } : undefined,
  };
  const ui = shallowView("views/UsageView", "UsageView", props, "en");
  t.after(() => ui.close());
  ui.render();
  await ui.settle();
  const byId = tag => ui.render().find(n => n["data-testid"] === "usage-page-" + tag);
  return {
    reads,
    async size(n) { byId("size").onChange({ target: { value: String(n) } }); await ui.settle(); },
    async next() { byId("next").onClick(); await ui.settle(); },
    async reload() { props.refreshSignal++; ui.render(); await ui.settle(); },
    order() {
      const byDuration = () => ui.render().find(n =>
        n.tag === "button" && textOf(n).startsWith(ui.t("durationColumn") + " "));
      byDuration().onClick();
      byDuration().onClick();
      ui.render();
    },
    snapshot() {
      const nodes = ui.render();
      const items = nodes.filter(n => n.entries?.some(e => e.label === "Attempt ID"));
      return {
        selected: byId("size").value,
        sort: nodes.find(n => n["aria-sort"])?.["aria-sort"],
        field: location.searchParams.get("limit"),
        order: location.searchParams.get("sort"),
        attempts: items.map(p => p.entries.find(e => e.label === "Attempt ID").value),
        durations: nodes.filter(n => n["data-label"] === ui.t("durationColumn")).map(textOf),
      };
    },
    get address() { return location.pathname + location.search; },
    get historyState() { return window.history.state; },
    get parent() { return props.navigation; },
  };
}

const fresh = () => ({ limit: 50, cursors: [null] });
const firstOnly = {
  selected: 1, field: "1", sort: "descending", order: "duration_ns:desc",
  attempts: [id(1)], durations: ["1 s"],
};

for (const controlled of [true, false]) {
  test("reopen the size and order written by UsageView, controlled=" + controlled, async t => {
    const current = await mount(t, "/usage", fresh());
    await current.size(1);
    current.order();
    assert.deepEqual(current.snapshot(), firstOnly);
    const opened = await mount(t, current.address, controlled ? fresh() : undefined);
    assert.deepEqual({ reads: opened.reads, result: opened.snapshot() }, {
      reads: [[null, 1]], result: firstOnly,
    }, "the same sorted address must show the same page");
  });
}

test("an explicit size replaces a different saved size, but does not displace a matching cursor", async t => {
  const page2 = { limit: 1, cursors: [null, cursor] };
  const same = await mount(t, "/usage?limit=1", page2);
  assert.deepEqual(same.reads, [[cursor, 1]]);
  assert.deepEqual(same.snapshot().attempts, [id(2)]);
  for (const size of [10, 25, 50]) {
    const changed = await mount(t, "/usage?limit=" + size, page2);
    assert.deepEqual(changed.reads, [[null, size]]);
    assert.deepEqual(changed.parent, { limit: size, cursors: [null] });
    assert.equal(changed.snapshot().selected, size);
  }
  for (const query of ["", "?limit=0", "?limit=2", "?limit=51", "?limit=abc"]) {
    const saved = await mount(t, "/usage" + query, page2);
    assert.deepEqual(saved.reads, [[cursor, 1]]);
    assert.deepEqual(saved.snapshot().attempts, [id(2)]);
  }
});

test("do not commit the reopened size on error, keep it for retry, then allow navigation and resize", async t => {
  const opened = await mount(t, "/usage?limit=1", fresh(), { failFirst: true });
  assert.deepEqual(opened.parent, fresh());
  await opened.reload();
  assert.deepEqual(opened.reads, [[null, 1], [null, 1]]);
  assert.deepEqual(opened.parent, { limit: 1, cursors: [null] });
  await opened.next();
  assert.deepEqual(opened.parent, { limit: 1, cursors: [null, cursor] });
  assert.deepEqual(opened.snapshot().attempts, [id(2)]);
  await opened.size(50);
  assert.deepEqual(opened.parent, fresh());
  assert.equal(opened.snapshot().field, null);
  assert.deepEqual(opened.reads.slice(-2), [[cursor, 1], [null, 50]]);
});

test("a read-only controlled parent keeps the selected cursor", async t => {
  const page2 = { limit: 1, cursors: [null, cursor] };
  const opened = await mount(t, "/usage?limit=25", page2, { readOnly: true });
  assert.deepEqual(opened.reads, [[cursor, 1]]);
  assert.deepEqual(opened.snapshot().attempts, [id(2)]);
});

for (const other of [10, 50, "next"]) {
  test("remount an earlier history entry after leaving UsageView from " + other, async t => {
    const current = await mount(t, "/usage", fresh());
    await current.size(1);
    current.order();
    const { address, historyState } = current;
    assert.deepEqual(current.snapshot(), firstOnly);
    if (other === "next") await current.next();
    else await current.size(other);
    assert.equal(current.snapshot().attempts[0], id(2));
    const back = await mount(t, address, current.parent, { historyState });
    assert.deepEqual(back.reads, [[null, 1]], "the earlier entry must reopen its own first page");
    assert.deepEqual(back.parent, { limit: 1, cursors: [null] });
    assert.deepEqual(back.snapshot(), firstOnly);
    await back.reload();
    assert.deepEqual(back.reads, [[null, 1], [null, 1]]);
    assert.deepEqual(back.snapshot(), firstOnly);
  });
}
