import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

test("M338-AIG-027 | the first provisioning receipt remains discoverable after 500 subsequent creations", (t) => {
  // Exercise the product query in isolation. No gateway, persistent DB or remote service.
  const source = readFileSync(new URL("../../src/audit/human/m321_suite.rs", import.meta.url), "utf8");
  const lookup = source.match(/fn m321_find_provisioned_workspace\([\s\S]*?\n    \}/)[0];
  const sql = lookup.match(/"(SELECT [^"]+ FROM events WHERE kind = \?1[^"]*)"/)[1];
  const kind = source.match(/M321_SUITE_PROVISION_WORKSPACE_KIND: &str = "([^"]+)"/)[1];
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE events(seq INTEGER PRIMARY KEY, kind TEXT, id TEXT, hash TEXT, payload TEXT)");
  const insert = db.prepare("INSERT INTO events VALUES(?,?,?,?,?)");
  const query = db.prepare(sql);
  function add(sequence) {
    const data = { slug:"office-"+sequence, idempotency_key:"00000000-0000-4000-8000-" + String(sequence).padStart(12,"0") };
    insert.run(sequence, kind, "event-"+sequence, "0".repeat(64), JSON.stringify({data}));
    return data;
  }
  const first = add(1);
  function candidates() { return query.all({"?1":kind}).map(row=>JSON.parse(row.payload).data); }
  for (let i=2;i<=500;++i) add(i);
  assert.ok(candidates().some(row=>row.idempotency_key===first.idempotency_key));
  add(501);
  const rows = candidates();
  assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE id='event-1'").get().n,1);
  assert.ok(rows.some(row=>row.idempotency_key===first.idempotency_key || row.slug===first.slug),
    "original key and slug lost from "+rows.length+" candidate receipts with all 501 still in SQLite");
});
