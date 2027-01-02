import { test } from "node:test";
import assert from "node:assert/strict";
import { renderView, textOf } from "./r2-view-harness.mjs";
import { HumanApiClient } from "../src/human-api.ts";
import { identity, uuid, secondUuid } from "./human-fixtures.mjs";

const now = new Date().toISOString();
const local = n => Array.from({length:n}, (_,i) => ({
  approval_id:"item-" + i, evaluation_id:"eval-" + i,
  action_label:"Review", action_summary:"Document " + i,
  requester_display_name:i===0?"Bureau Nord":"Bureau Sud", target_scope_label:"office",
  reason_code:"awaiting", reason_message:"Awaiting review", policy_version:"1",
  status:"pending", requested_at:now, expires_at:null,
  intent_digest:"sample", audit_hash:"sample", can_decide:true,
}));
const feed = (...ids) => ({
  version:1,lane:"cloud",total_pending:ids.length,urgent_count:0,generated_at:now,
  sources:[{app:"ai-guard",status:"ok",total_pending:ids.length,urgent_count:0}],
  items:ids.map(id=>({id,app:"ai-guard",title:"Dossier "+id,kind:"approval",
    workspace:id,actor:"Bureau "+id,created_at:now,priority:"normal",target_path:"/approvals"})),
});
async function mount(t, read, items=[], locale="fr") {
  const submitted=[];
  const client = new HumanApiClient("fixture",{onAuthentication(){},onContextInvalidated(){}},
    async (path,options) => {
      if (path === "/api/v1/human/identity") return Response.json(identity());
      if (path === "/api/v1/human/approvals")
        return Response.json({version:1,evaluated_at:now,items,
          read_receipt:{request_id:uuid,audit_event_id:secondUuid,received_at:now}});
      if (path === "/api/v1/human/suite/approvals-feed") return Response.json(await read());
      if (path === "/api/v1/human/approvals/batch-decide") {
        const {ids,decision}=JSON.parse(options.body);
        submitted.push(ids);
        return Response.json({version:1,batch_id:"sample",decision,decided_at:now,
          succeeded:ids.map(id=>({id,decision})),failed:[],batch_audit_event_id:"batch",batch_audit_hash:"sample"});
      }
      throw new Error("Unexpected route "+path);
    });
  await client.identity();
  const context = client.selectContext("context-admin");
  const ui = await renderView("ApprovalsView",{api:client,context,refreshSignal:0},locale);
  t.after(async()=>{ await ui.close(); client.close(); });
  await ui.do();
  return {ui,submitted,click:id=>ui.do(()=>ui.get(id).onClick()),
    type:(id,value)=>ui.do(()=>ui.get(id).onChange({target:{value}}))};
}

test("M338-AIG-B001 | last requested refresh wins even when the previous response finishes later", async t => {
  const first = Promise.withResolvers();
  let requests=0;
  const {ui,click}=await mount(t,()=>++requests===1 ? first.promise : feed("recent"));
  await click("m321-approvals-tab-suite");
  await ui.change({refreshSignal:1});
  await ui.do();
  assert.equal(requests,2);
  assert.ok(ui.get("m321-suite-inbox-item-recent"));
  await ui.do(()=>first.resolve(feed("old")));
  await ui.do();
  assert.deepEqual({recent:!!ui.get("m321-suite-inbox-item-recent"),old:!!ui.get("m321-suite-inbox-item-old")},
    {recent:true,old:false});
});

test("M338-AIG-B002 | outage cannot render the same empty box as a verified empty inbox",async t=>{
  let offline=false,requests=0;
  const {ui,click}=await mount(t,()=>{requests++;if(offline) throw new TypeError("disconnected");return feed();});
  await click("m321-approvals-tab-suite");
  const empty=ui.get("approvals-empty-suite-empty").title;
  assert.ok(empty && ui.text.includes(empty));
  offline=true;
  await click("approvals-btn-suite-refresh");
  await ui.do();
  assert.equal(requests,2);
  assert.ok(!ui.text.includes(empty)||ui.nodes.some(n=>n.role==="alert"),"failed refresh still says: "+empty);
});

test("M338-AIG-B003 | search filters the displayed Suite workspace as well as local requests",async t=>{
  const {ui,click,type}=await mount(t,()=>feed("Nord","Sud"),local(2));
  await type("m321-approvals-search","Nord");
  assert.equal(ui.nodes.filter(n=>n["data-testid"]==="approval-pending-card").length,1);
  await click("m321-approvals-tab-suite");
  assert.equal(ui.get("m321-approvals-search").value,"Nord");
  assert.ok(ui.get("m321-suite-inbox-item-Nord"));
  assert.equal(!!ui.get("m321-suite-inbox-item-Sud"),false,"non-matching Bureau Sud remains in Suite results");
});

test("M338-AIG-B004 | select-all must advertise the size of the batch that will actually be submitted",async t=>{
  const {ui,click,type,submitted}=await mount(t,()=>feed(),local(51));
  const select=ui.get("m321-approvals-select-all");
  const advertised=Number(textOf(select).match(/\d+/)[0]);
  assert.equal(ui.nodes.filter(n=>n["data-testid"]==="approval-pending-card").length,51);
  await click("m321-approvals-select-all");
  const checked=ui.nodes.filter(n=>n["data-testid"]==="m321-approval-select-checkbox"&&n.checked);
  await type("m321-approvals-batch-reason","Relecture");
  await click("m321-approvals-batch-approve");
  assert.equal(submitted.length,1);
  assert.equal(checked.length,submitted[0].length);
  assert.equal(submitted[0].length,advertised);
});

test("M338-AIG-B005 | an older unanswered item must remain reachable after 100 newer decisions", async t => {
  const {DatabaseSync} = await import("node:sqlite");
  const {readFileSync} = await import("node:fs");
  const src=readFileSync(new URL("../../src/audit/human/guard_telemetry.rs",import.meta.url),"utf8");
  const sql=src.match(/"(SELECT g\.evaluation_id, g\.action_id,[^"]*?FROM guard_v1_evaluations g[^"]*)"/)[1];
  const limit=Number(src.match(/const MAX_APPROVAL_ITEMS: usize = (\d+)/)[1]);
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec("CREATE TABLE events(seq INTEGER PRIMARY KEY,payload TEXT); CREATE TABLE guard_v1_evaluations (evaluation_id TEXT, action_id TEXT, reason_code TEXT, reason_message TEXT, policy_version TEXT, target_scope TEXT, intent_digest TEXT, expires_at_ms INTEGER, observed_at_ms INTEGER, audit_hash TEXT, audit_seq INTEGER, decision TEXT)");
  const insert=db.prepare("INSERT INTO guard_v1_evaluations(evaluation_id,action_id,observed_at_ms,audit_seq,decision) VALUES(?,?,?,?,'require_approval')");
  // The actual SQL determines which rows reach the projection. The decisions
  // are fixtures, as the Rust request handler itself is not started.
  const source=local(limit+1);
  function add(i) { insert.run(source[i].evaluation_id,"doc-"+i,Date.parse(now)-limit+i,i); }
  const rowById=new Map(source.map((row,i)=>[row.evaluation_id,i===0 ? row : {...row,status:"approved",can_decide:false}]));
  const select=db.prepare(sql);
  const items=[];
  function project() {
    items.splice(0,items.length,...select.all({"?1":limit}).map(row=>rowById.get(row.evaluation_id)));
  }
  for (let i=0;i<limit;i++) add(i);
  project();
  const {ui}=await mount(t,()=>feed(),items);
  const count=()=>ui.nodes.filter(n=>n["data-testid"]==="approval-pending-card").length;
  assert.equal(count(),1);
  add(limit);
  project();
  await ui.change({refreshSignal:1});
  await ui.do();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM guard_v1_evaluations WHERE evaluation_id=?").get("eval-0").n,1);
  assert.equal(count(),1,"unanswered eval-0 disappeared at "+(limit+1)+" rows; "+textOf(ui.get("m321-approvals-tab-critical")));
});
