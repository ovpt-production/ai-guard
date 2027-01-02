import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { renderView } from "./r2-view-harness.mjs";
import { HumanApiClient } from "../src/human-api.ts";
import { identity, catalogue, own, event, page } from "./human-fixtures.mjs";

const read=path=>readFileSync(new URL("../../"+path,import.meta.url),"utf8");
const suite=read("src/api/human/m321_suite.rs");
const journal=read("src/api/human.rs");
function extract(src,start,end) {
  const a=src.indexOf(start),b=src.indexOf(end,a+start.length);
  assert.ok(a>=0&&b>a,"Source boundaries have changed, update the contract fixture");
  return src.slice(a,b);
}
const sort=extract(suite,"all_items.sort_by(|a, b|","let total_pending:");
const query=extract(journal,"let normalize_text =","let trace_lower =");
const match=extract(journal,"if let Some(q) = &q_lower","\n    });");
const outcome=extract(read("src/model.rs"),"pub enum Outcome","#[derive(");
const temp=mkdtempSync(join(tmpdir(),"m338b-ai-guard-"));
const bin=join(temp,"native");
const rust=String.raw`
#![allow(dead_code)]
// Standalone adapters supply the fields referenced by the product closures.
// Only metadata is requested; attempting to read event contents fails this probe.
struct Request { id:String, priority:String, created_at:String, expires_at:Option<String> }
struct Query { search_q:Option<String> }
struct Resource { resource_id:String }
struct Metadata {
    kind:String, source:String, id:String, resource:Resource,
    decision:Option<model::Outcome>, data_workspace_slug:Option<String>,
    actor_display_name:Option<String>, resource_display_name:Option<String>,
    reason:Option<String>, host:Option<String>,
}
struct Item { metadata:Metadata, content:Option<()> }
mod model { ${outcome} }
mod serde_json { pub fn to_string(_: &()) -> Result<String,()> { panic!("no content expected") } }
fn main() {
    let args:Vec<String>=std::env::args().skip(1).collect();
    if args[0]=="sort" {
        let mut all_items:Vec<Request>=args[1..].chunks_exact(3).map(|p|Request{
           id:p[0].clone(),priority:"normal".into(),created_at:p[1].clone(),expires_at:(!p[2].is_empty()).then(||p[2].clone())
        }).collect();
        ${sort}
        for row in all_items { println!("{}",row.id); }
    } else {
        let key=Query{search_q:Some(args[1].clone())};
        let item=Item{content:None,metadata:Metadata{
           kind:"command.completed".into(), source:"fixture".into(),id:args[2].clone(),
           resource:Resource{resource_id:args[3].clone()},decision:Some(model::Outcome::Allow),
           data_workspace_slug:None,actor_display_name:Some(args[4].clone()),resource_display_name:None,
           reason:None,host:None
        }};
        let m=&item.metadata;
        ${query}
        let keep=|| { ${match} };
        println!("{}",keep());
    }
}`;
execFileSync(process.env.RUSTC||"rustc",["--edition=2024","-","-o",bin],{
  input:rust,env:{...process.env,CLANG_MODULE_CACHE_PATH:temp},timeout:60000,
});
const run=(...args)=>execFileSync(bin,args,{encoding:"utf8",timeout:5000}).trim();
const instant="2027-01-01T10:00:00Z";
const row=(id,created_at,expires_at)=>({id,created_at,expires_at,app:"ai-guard",kind:"approval",
  title:"Office "+id,priority:"normal",target_path:"/approvals"});

async function order(t,items) {
  const out=run("sort",...items.flatMap(item=>[item.id,item.created_at,item.expires_at??""])).split("\n");
  const api={pendingApprovals:async()=>({items:[],malformed_count:0}),suiteApprovalsFeed:async()=>({
    items:out.map(id=>items.find(r=>r.id===id)),sources:[],total_pending:items.length,urgent_count:0,
  })};
  const ui=await renderView("ApprovalsView",{api,context:identity().contexts[1],refreshSignal:0},"fr");
  t.after(()=>ui.close());
  await ui.do(()=>ui.get("m321-approvals-tab-suite").onClick());
  return ui.nodes.map(n=>n["data-testid"]).filter(id=>id?.startsWith("m321-suite-inbox-item-")).map(id=>id.split("-").at(-1));
}
test("M338-AIG-B019 | expiry and creation order compare instants across UTC offsets",async t=>{
  const first="2027-01-01T12:00:00+02:00",second="2027-01-01T11:00:00Z";
  assert.ok(Date.parse(first)<Date.parse(second));
  const canonical=await order(t,[row("early",instant,new Date(first).toISOString()),row("late",instant,second)]);
  assert.deepEqual(canonical,["early","late"]);
  const expiry=await order(t,[row("early",instant,first),row("late",instant,second)]);
  const creation=await order(t,[row("early",first,null),row("late",second,null)]);
  assert.deepEqual({expiry,creation},{expiry:["early","late"],creation:["late","early"]});
});

async function journalUi(t) {
  const seen=[];
  const row=event("metadata","Équipe-RD");
  row.metadata.actor_display_name="Bureau Nord";
  const api=new HumanApiClient("fixture",{onAuthentication(){},onContextInvalidated(){}},async path=>{
    if(path==="/api/v1/human/identity") return Response.json(identity());
    if(path.startsWith("/api/v1/human/events/recent?"))
      return Response.json(page("context-a",[],{view:"metadata",order:"newest_first",live_cursor:"current"}));
    const url=new URL(path,"https://example.invalid");
    assert.equal(url.pathname,"/api/v1/human/events");
    assert.equal(url.searchParams.get("view"),"metadata");
    const q=url.searchParams.get("q");
    const hit=run("query",q,row.metadata.id,row.metadata.resource.resource_id,row.metadata.actor_display_name)==="true";
    seen.push([q,hit]);
    return Response.json(page("context-a",hit?[row]:[],{view:"metadata"}));
  });
  await api.identity();
  const context=api.selectContext("context-a");
  context.operations=catalogue({events_read_metadata:own});
  const ui=await renderView("JournalView",{api,context,refreshSignal:0},"fr");
  t.after(async()=>{await ui.close();api.close();});
  async function search(q){
    await ui.do(()=>ui.get("m321-journal-server-q").onChange({target:{value:q}}));
    await ui.do(()=>{void ui.get("m321-journal-server-submit").onClick();});
    await ui.do();
    assert.equal(seen.at(-1)?.[0],q);
    return !!ui.get("journal-btn-inspect-item-0");
  }
  return {search,ui,seen};
}
test("M338-AIG-B020 | the journal search advertised for actor names actually finds the actor",async t=>{
  const {ui,search,seen}=await journalUi(t);
  assert.match(ui.get("m321-journal-server-q").placeholder,/acteur/);
  assert.equal(await search("Équipe-RD"),true);
  const found=await search("Bureau Nord");
  assert.ok(found,JSON.stringify(seen));
});
test("M338-AIG-B021 | lower-case French search must retain accented matches across TS and Rust",async t=>{
  const {search,seen}=await journalUi(t);
  assert.equal(await search("Équipe-rd"),true);
  const found=await search("équipe-rd");
  assert.ok(found,JSON.stringify(seen));
});
