import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHumanEventPage, parseHumanRecentEventPage } from "../src/human-model.ts";
import { context, event, page } from "./human-fixtures.mjs";
import { shallowView } from "./r2-view-harness.mjs";

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const time = n => new Date(Date.parse("2026-11-01T10:00:00Z") + n * 1000).toISOString();
const entry = (n, project, kind = "project") => ({
  metadata: { ...event().metadata, id: id(n), timestamp: time(n), received_at: time(n),
    resource: { kind, resource_id: id(project) } },
  content: null,
});
const receipt = n => ({ request_id: id(2000 + n), audit_event_id: id(4000 + n), received_at: time(n) });
const latest = items => Number(items[0].metadata.id.slice(-12));
const batch = items => parseHumanEventPage(page("context-a", items, {
  view: "metadata", read_receipt: receipt(Number(items.at(-1).metadata.id.slice(-12))),
}), false, "stream");
const first = (items, next) => parseHumanRecentEventPage(page("context-a", items, {
  view: "metadata", order: "newest_first", live_cursor: "newest",
  has_more: !!next, next_cursor: next ? "previous" : null, read_receipt: receipt(latest(items)),
}), true);

async function journal(t, locale, items, next = null) {
  let publish, download;
  const api = {
    recentEvents: async ({cursor}) => {
      if (cursor === "previous") {
        return parseHumanRecentEventPage(page("context-a", next, {
          view: "metadata", order: "newest_first", live_cursor: null, read_receipt: receipt(5),
        }), false);
      }
      return first(items, next);
    },
    listen(_query, signal, send, status) {
      publish = send;
      status("live");
      return new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    },
  };
  const props = { api, context: context(), refreshSignal: 0 };
  const ui = shallowView("views/JournalView", "JournalView", props, locale);
  t.after(() => ui.close());
  ui.render();
  await ui.settle();
  const byId = key => ui.render().find(p => p["data-testid"] === "journal-" + key);
  const captured = new Error("local file");
  t.mock.method(URL, "createObjectURL", blob => { download = blob; throw captured; });
  async function report(kind) {
    assert.throws(() => byId("export-" + kind).onSelect(), e => e === captured);
    const text = await download.text();
    const rows = kind === "csv"
      ? text.trimEnd().split("\r\n").slice(1).map(s => s.slice(1, -1).split('","'))
      : text.split("\n").filter(s => s.startsWith("| ")).slice(2).map(s => s.slice(2, -2).split(" | "));
    return rows.map(cols => [cols[0], cols[3]]);
  }
  return {
    add(...rows) { publish(batch(rows), "after"); },
    search(value) { byId("search-input").onChange({ target: { value } }); },
    rows() { return ui.render().filter(p => p["data-label"] === ui.t("resourceColumn")).map(p => p.children); },
    inspect(keepOpen = false) {
      byId("inspect-btn").onClick();
      const drawer = ui.render().find(p => p.dataTestId === "journal-inspection-drawer");
      const result = [drawer.summary.primaryRefId, drawer.summary.what];
      if (!keepOpen) drawer.onClose();
      return result;
    },
    closeDetail() {
      const current = ui.render().find(p => p.dataTestId === "journal-inspection-drawer");
      current.onClose();
      return current.summary.what;
    },
    async older() { await byId("load-older").onClick(); await ui.settle(); },
    async refresh() { props.refreshSignal++; ui.render(); await ui.settle(); },
    report,
  };
}

for (const locale of ["fr", "en"]) {
  const name = locale === "fr" ? "Projet #1" : "Project #1";
  for (const project of [12, 11]) {
    test("live project " + project + " cannot replace the project named in the search, " + locale, async t => {
      const ui = await journal(t, locale, [entry(1, 11)]);
      ui.search(name);
      assert.deepEqual(ui.inspect(), [id(1), name]);
      ui.add(entry(2, project));
      const rows = project === 11 ? [2, 1] : [1];
      const expected = rows.map(n => [time(n), name]);
      assert.deepEqual({
        detail: ui.inspect(), labels: ui.rows(), csv: await ui.report("csv"), markdown: await ui.report("md"),
      }, {
        detail: [id(rows[0]), name], labels: rows.map(() => name), csv: expected, markdown: expected,
      }, "the live resource changed under an unchanged search");
    });
  }
}

test("existing projects keep their labels through reordering, a replay and a new resource kind", async t => {
  const ui = await journal(t, "fr", [entry(2, 11), entry(1, 12)]);
  ui.search("Projet #2");
  assert.deepEqual(ui.inspect(), [id(1), "Projet #2"]);
  ui.add(entry(3, 12));
  ui.add(entry(3, 12), entry(4, 12, "session"));
  assert.deepEqual(await ui.report("csv"), [[time(3), "Projet #2"], [time(1), "Projet #2"]]);
  ui.search("");
  assert.deepEqual(ui.rows(), ["Session #3", "Projet #2", "Projet #1", "Projet #2"]);
});

test("a full window never gives an evicted project's label to a new project", async t => {
  const ui = await journal(t, "en", [entry(2, 11), entry(1, 12)]);
  ui.search("Project #2");
  assert.deepEqual(ui.inspect(true), [id(1), "Project #2"]);
  for (let n = 3; n <= 1000; n += 100) {
    ui.add(...Array.from({ length: Math.min(100, 1001 - n) }, (_, i) => entry(n + i, 11)));
  }
  assert.deepEqual(ui.rows(), ["Project #2"]);
  ui.add(entry(1001, 13));
  assert.deepEqual(ui.rows(), [], "an evicted project cannot be replaced by a match from a different one");
  assert.equal(ui.closeDetail(), "Project #2");
  ui.search("");
  const names = ui.rows();
  assert.equal(names.length, 1000);
  assert.equal(names[0], "Project #3");
  assert.deepEqual([...new Set(names.slice(1))], ["Project #1"]);
});

test("an older page and a refresh preserve the numbers of projects still visible", async t => {
  const page = [entry(3, 11), entry(2, 12)];
  const ui = await journal(t, "en", page, [entry(1, 13)]);
  ui.add(entry(4, 12));
  await ui.older();
  assert.deepEqual(ui.rows(), ["Project #2", "Project #1", "Project #2", "Project #3"]);
  page.unshift(entry(4, 12));
  await ui.refresh();
  assert.deepEqual(ui.rows(), ["Project #2", "Project #1", "Project #2"]);
});
