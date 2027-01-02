import { test } from "node:test";
import assert from "node:assert/strict";
import { renderView, textOf } from "./r2-view-harness.mjs";
import { HumanApiClient } from "../src/human-api.ts";
import { event, page, identity, catalogue, own } from "./human-fixtures.mjs";

function results(n,label="doc") {
  return Array.from({length:n},(_,i)=>{
    const row=event("metadata",label+"-"+i);
    row.metadata.id="00000000-0000-4000-8000-"+String(i+1).padStart(12,"0");
    return row;
  });
}
async function mount(t, read) {
  const calls=[];
  const client=new HumanApiClient("fixture",{onAuthentication(){},onContextInvalidated(){}},
    async path=>{
      if (path==="/api/v1/human/identity") return Response.json(identity());
      if (path.startsWith("/api/v1/human/events/recent?"))
        return Response.json(page("context-a",[],{view:"metadata",order:"newest_first",live_cursor:"current"}));
      assert.ok(path.startsWith("/api/v1/human/events?"));
      const params=new URL(path,"https://example.invalid").searchParams;
      calls.push(params.get("q"));
      const rows=await read(params);
      return Response.json(page("context-a",rows,{view:"metadata"}));
    });
  await client.identity();
  const context=client.selectContext("context-a");
  context.operations=catalogue({events_read_metadata:own});
  const ui=await renderView("JournalView",{api:client,context,refreshSignal:0},"fr");
  t.after(async()=>{await ui.close();client.close();});
  const type=value=>ui.do(()=>ui.get("m321-journal-server-q").onChange({target:{value}}));
  const click=id=>ui.do(()=>{void ui.get(id).onClick();});
  const search=async q=>{await type(q);await click("m321-journal-server-submit");await ui.do();};
  return {ui,search,click,calls};
}

test("M338-AIG-B011 | inspection must be reachable for every hit reported by the journal",async t=>{
  const {ui,search,calls}=await mount(t,p=>results(Number(p.get("q"))));
  const count=()=>ui.nodes.filter(n=>n["data-testid"]?.startsWith("journal-btn-inspect-item-")).length;
  await search("15");
  assert.equal(count(),15);
  await search("16");
  assert.deepEqual(calls,["15","16"]);
  assert.match(textOf(ui.get("journal-badge-apply-server-filter")),/^16/);
  assert.ok(ui.text.includes("doc-14"));
  assert.equal(count(),16,"last reported hit doc-15 has no inspection control or navigation");
});

test("M338-AIG-B012 | Reset must invalidate a pending server search",async t=>{
  const late=Promise.withResolvers();
  const {ui,search,click,calls}=await mount(t,p=>p.get("q")==="Nord"?results(1,"Nord"):late.promise);
  await search("Nord");
  assert.ok(ui.text.includes("Nord-0"));
  await search("Sud");
  assert.equal(ui.get("m321-journal-server-submit").loading,true);
  const reset=ui.get("journal-btn-reset-server-filter");
  assert.ok(reset && !reset.disabled);
  await click("journal-btn-reset-server-filter");
  assert.equal(ui.get("m321-journal-server-results"),undefined);
  await ui.do(()=>late.resolve(results(1,"Sud")));
  await ui.do();
  assert.deepEqual(calls,["Nord","Sud"]);
  assert.equal(ui.get("m321-journal-server-q").value,"");
  assert.equal(ui.text.includes("Sud-0"),false,"a result for Sud returned after reset with an empty query");
});

test("M338-AIG-B025 | a filtered empty first page cannot hide a valid next page",async t=>{
  const calls=[];
  const api=new HumanApiClient("fixture",{onAuthentication(){},onContextInvalidated(){}},async path=>{
    if(path==="/api/v1/human/identity") return Response.json(identity());
    if(path.startsWith("/api/v1/human/events/recent?"))
      return Response.json(page("context-a",[],{view:"metadata",order:"newest_first",live_cursor:"current"}));
    const query=new URL(path,"https://example.invalid").searchParams;
    assert.equal(query.get("q"),"Nord");
    calls.push(query.get("cursor"));
    if(query.get("cursor")==="second")return Response.json(page("context-a",results(1,"Nord"),{view:"metadata"}));
    return Response.json(page("context-a",[],{view:"metadata",has_more:true,next_cursor:"second"}));
  });
  await api.identity();
  const context=api.selectContext("context-a");
  context.operations=catalogue({events_read_metadata:own});
  const ui=await renderView("JournalView",{api,context,refreshSignal:0},"fr");
  t.after(async()=>{await ui.close();api.close();});
  const witness=await api.events({view:"metadata",limit:50,q:"Nord",cursor:"second"});
  assert.equal(witness.items[0].metadata.resource.resource_id,"Nord-0");
  calls.length=0;
  await ui.do(()=>ui.get("m321-journal-server-q").onChange({target:{value:"Nord"}}));
  await ui.do(()=>{void ui.get("m321-journal-server-submit").onClick();});
  await ui.do();
  const panel=ui.get("m321-journal-server-results");
  assert.ok(panel);
  const title=textOf(ui.get("journal-badge-apply-server-filter"));
  const navigable=ui.nodes.some(n=>/journal.*server.*(?:more|next)/.test(n["data-testid"]??""));
  assert.ok(navigable||ui.text.includes("Nord-0"),"only "+calls.length+" page fetched. Badge: "+title);
});
