import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { compileFunction } from "node:vm";
import { stripTypeScriptTypes } from "node:module";
import { HumanApiClient } from "../src/human-api.ts";
import { adminUrls, parseUsagePage } from "../src/admin-model.ts";
import { M321_URLS } from "../src/m321-suite-model.ts";
import { usagePage } from "./admin-fixtures.mjs";
import { workerIdentity, uuid } from "./human-fixtures.mjs";

const source = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8");
const store = source("src/audit/human_usage.rs");
const gateway = source("src/api/human/m321_suite.rs").match(/async fn admin_usage_export\([\s\S]*?\n\}/)[0];
const list = source("src/api/human/admin.rs").match(/async fn usage\([\s\S]*?\n\}/)[0];

// Inspect the input/output contract of the Rust handlers, not a simulated Rust execution.
test("M338-AIG-008 | period must participate in selection, not just cursor identity and labels", () => {
  const paths = [adminUrls.usage(null, 50, {period:"7d"}), M321_URLS.usageExport({period:"7d"})];
  const ignored = [];
  for (const [i, path] of paths.entries()) {
    const url = new URL(path, "https://example.invalid");
    assert.equal(url.searchParams.get("period"), "7d");
    if (url.searchParams.has("from_ts")) continue;
    const fn = (i === 0 ? list : gateway)
      .replace(/let period = [\s\S]*?;\n/, "")
      .replace(/period: period\.clone\(\),/, "")
      .split("let exported_at =")[0];
    if (!/\bperiod\b/.test(fn)) ignored.push(url.pathname);
  }
  assert.deepEqual(ignored, [], "period does not affect a single date comparison or data source");
});

test("M338-AIG-009 | if SQLite has a continuation, export must consume it or report truncation", (t) => {
  const sql = store.match(/"(SELECT attempt_id,payload_json FROM worker_allocations [^"]+)"/)[1];
  const first = gateway.match(/\.human_usage\(&scope, &frame, None, (\d+),/);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE worker_allocations (attempt_id TEXT PRIMARY KEY, payload_json TEXT)");
  const insert = db.prepare("INSERT INTO worker_allocations VALUES (?,?)");
  const limit = Number(first?.[1] ?? 100);
  const id = n => "00000000-0000-4000-8000-" + n.toString().padStart(12, "0");
  for (let n=1; n<=limit+1; n++) insert.run(id(n), JSON.stringify({attempt_id:id(n)}));
  const read = db.prepare(sql);
  const page = read.all({"?1":"", "?2":limit+1});
  assert.equal(page.length, limit+1);
  assert.equal(read.get({"?1":page[limit-1].attempt_id,"?2":limit+1}).attempt_id, id(limit+1));
  assert.ok(!first || /\b(?:has_more|after_attempt_id|next_cursor|truncated)\b/.test(gateway),
    "allocation " + (limit+1) + " is on the next page, but export ignores continuation");
});

test("M338-AIG-010 | a non-billable terminal observation is not proof of a blocked request", () => {
  const item = {
    attempt_id:uuid, worker_id:uuid, terminal_observation_id:"done",
    started_at:"2026-11-18T10:00:00.000000000Z", finished_at:"2026-11-18T10:00:01.000000000Z",
    duration_ns:"1000000000", cpu_millicore_nanoseconds:"100", memory_byte_nanoseconds:"100",
    method_version:1, billable:false,
    source:{authority_id:"local",runtime_kind:"docker",container_id:"one",spec_hash:"0".repeat(64),provenance:"observed"},
  };
  const page = usagePage("e".repeat(64), {items:[item]});
  const parsed = parseUsagePage(page, {contextId:page.context_id,authorizationVersion:page.authorization_version});
  assert.equal(parsed.items[0].billable, false);
  assert.match(store, /&& !allocation\.billable/);
  const expression = gateway.match(/let blocked_count = ([^;]+);/)?.[1] ?? "";
  assert.doesNotMatch(expression, /filter\(\|\w+\| !\w+\.billable\)/);
});

for (const format of ["csv", "json"]) {
  test("M338-AIG-011 | a 200 HTML interstitial is not a " + format + " download", async (t) => {
    let calls = 0;
    const api = new HumanApiClient("fixture", {onAuthentication(){},onContextInvalidated(){}},
      async path => {
        if (path === "/api/v1/human/identity") return Response.json(workerIdentity());
        assert.equal(path, M321_URLS.usageExport({format}));
        calls++;
        return new Response("<html>Temporarily unavailable</html>", {headers:{"Content-Type":"text/html"}});
      });
    t.after(() => api.close());
    await api.identity();
    api.selectContext("context-workers");
    await assert.rejects(api.usageExport({format}));
    assert.equal(calls,1);
  });
}

test("M338-AIG-012 | export interruption must reach a user-visible error surface", async () => {
  const view = source("front/src/views/UsageView.tsx");
  const handler = view.match(/const handleUsageExport = async[\s\S]*?\n  \};/)[0];
  const visible = [], busy = [];
  let attempts = 0;
  const deps = {
    exportingFormat:null, periodFilter:"7d", wsFilter:"", traceFilter:"",
    api:{ async usageExport(){ attempts++; throw new TypeError("network disconnected"); } },
    setExportingFormat:v=>busy.push(v), setError:v=>visible.push(v), toast:{error:v=>visible.push(v)}, t:key=>key,
  };
  const run = compileFunction(stripTypeScriptTypes(handler)+"\nreturn handleUsageExport;", Object.keys(deps))(...Object.values(deps));
  await run("csv");
  assert.equal(attempts,1);
  assert.deepEqual(busy, ["csv",null]);
  assert.ok(visible.some(Boolean), "an interrupted download must not fail silently");
});
