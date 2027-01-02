import {test} from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {context,principal,catalogue,organization,tenantScope,uuid,secondUuid} from "./human-fixtures.mjs";

// Use the repository React DOM host. Expose toast observations, and adapt
// unloaded child controls without replacing the state machine under test.
const harness=new URL("./r2-view-harness.mjs",import.meta.url).href;
const override=registerHooks({load(url,c,next){
  const r=next(url,c);
  if(url!==harness)return r;
  const source=Buffer.from(r.source).toString()
    .replace("function ensureDomHost()","export function ensureDomHost()")
    .replace("const noopToast = {","export const noopToast = {info(){},")
    .replace("DropdownMenu: widget, Tabs: widget,","RadixSelect: wrapped('RadixSelect'), DropdownMenu: widget, Tabs: widget,")
    .replace("default: React, memo: (fn) => fn","default: React, lazy:()=>wrapped('LazyChild'), memo: (fn) => fn")
    .replace("get nodes() { return nodes; }","host, get nodes() { return nodes; }");
  return {...r,source};
}});
const {renderView,renderComponent,textOf,ensureDomHost,noopToast}=await import(harness);
override.deregister();
ensureDomHost();
globalThis.HTMLElement=document.body.constructor;
HTMLElement.prototype.scrollIntoView=()=>{};
window.location=new URL("https://example.invalid/");
const visit=(state,title,path)=>{window.location=new URL(path,window.location);};
window.history={pushState:visit,replaceState:visit};
function actions(t,ui){
  t.after(()=>ui.close());
  function get(id){const x=ui.get(id);assert.ok(x,"Expected control "+id);return x;}
  const click=id=>ui.do(()=>{const n=get(id);assert.notEqual(n.disabled,true,id);n.onClick();});
  const change=(id,value)=>ui.do(()=>get(id).onChange({target:{value,checked:!!value}}));
  const select=(id,value)=>ui.do(()=>get(id).onValueChange(value));
  return {ui,get,click,change,select};
}
const admin=()=>({...context("a".repeat(64),"administration"),
 capabilities:["read_metadata","read_tenant_metadata","manage_memberships","stop_session"],
 operations:catalogue({resources_read:organization,events_read_metadata:organization,
 workers_read:tenantScope,brokers_read:tenantScope,summary_read:tenantScope,quota_read:tenantScope,
 usage_read:tenantScope,memberships_read:organization,memberships_manage:["granted","organization","available"]})});
const marker=i=>"00000000-0000-4000-8000-"+String(i).padStart(12,"0");
const deferred=()=>Promise.withResolvers();
import {event,page} from "./human-fixtures.mjs";
import {HumanApiError} from "../src/human-api.ts";
const {makeTrends}=await import(harness);
const detail="journal-inspection-drawer",older="journal-load-older",inspect="journal-inspect-btn",shown="journal-shown-count";
const query="m321-journal-server-q",trace="m321-journal-server-trace",ws="m321-journal-server-ws",submit="m321-journal-server-submit";
const stamp="2027-01-01T10:00:00Z";
const row=(n,changes={})=>({metadata:{...event().metadata,id:marker(n),resource:{kind:"session",resource_id:"project-"+n},
 timestamp:new Date(Date.parse(stamp)+n*1000).toISOString(),received_at:new Date(Date.parse(stamp)+n*1000).toISOString(),
 resource_display_name:"Projet "+n,data_workspace_slug:"office-"+n,data_workspace_id:marker(4000+n),...changes},content:null});
const packet=(rows,cursor=null,extra={})=>page("office",rows,{live_cursor:null,has_more:!!cursor,next_cursor:cursor,...extra});
async function journal(t,{path="/audit",stubs={},lang="fr",stream=false,props={}}={}){
 window.location=new URL(path,"https://example.invalid/");
 const nav=[],sim=[],calls=[],trends=[];
 const api={recentEvents:async req=>{calls.push(req);return packet([row(3),row(2,{decision:"review"}),row(1,{decision:"deny",provenance:"declared"})]);},
  journalTrends:async win=>{trends.push(win);return makeTrends(win,stamp,1);},...stubs};
 const ctx={...admin(),id:"office",operations:catalogue({resources_read:organization,events_read_metadata:organization,
  journal_trends_read:organization,...(stream?{events_stream:organization}:{})})};
 const ui=await renderView("JournalView",{context:ctx,api,refreshSignal:0,onNavigate:x=>nav.push(x),onOpenSimulator:x=>sim.push(x),...props},lang);
 const a=actions(t,ui);const count=()=>textOf(a.get(shown)).replace(/\s/g,"");
 return {...a,nav,sim,calls,trends,count};
}
test("D • provenance, type de ressource, décision, état vide, réinitialisation de la recherche et lien vers la ligne",async t=>{
 const {ui,get,change,click,count,sim}=await journal(t);
 assert.match(count(),/3\/3/);
 await change("journal-select-all","declared");await change("journal-select-all-2","session");await click("journal-filter-deny");
 assert.match(count(),/1\/3/);assert.equal(window.location.searchParams.get("origin"),"declared");
 await click(inspect);assert.equal(get(detail).summary.primaryRefId,uuid);
 await click("m321-journal-drawer-simulator");assert.deepEqual(sim,["project-1"]);
 await click("journal-reset-filters-btn");assert.match(count(),/3\/3/);assert.equal(window.location.searchParams.has("origin"),false);
 await change("journal-search-input","introuvable");get("journal-empty-no-events-title");
 await click("journal-empty-reset-filters");assert.equal(get("journal-search-input").value,"");assert.match(count(),/3\/3/);
});
test("D • la recherche distante transmet les critères nettoyés, puis l’inspection du deuxième résultat porte la bonne référence",async t=>{
 const filters=[];
 const {ui,get,click,change,nav,calls}=await journal(t,{stubs:{events:async q=>{filters.push(q);return packet([row(10),row(11)]);}}});
 await change(query,"  Atelier  ");await change(trace,"  suivi-1  ");await change(ws,"  office  ");await click("journal-filter-review");await click(submit);
 assert.deepEqual(filters,[{view:"metadata",limit:50,resource:undefined,decision:"review",q:"Atelier",trace:"suivi-1",ws:"office"}]);
 await click("journal-btn-inspect-item-1");assert.equal(get(detail).rawJson.id,marker(11));
 await click("m321-journal-drawer-egress");assert.deepEqual(nav,["egress"]);assert.equal(get(detail).open,false);
 await click("journal-btn-reset-server-filter");assert.ok(!ui.get("m321-journal-server-results"));
 assert.deepEqual([get(query).value,get(trace).value,get(ws).value],["","",""]);
});
test("D • restreindre le journal à une ressource depuis son détail puis rétablir la vue complète",async t=>{
 const {ui,get,click,calls}=await journal(t);
 await click(inspect);const selected=get(detail).rawJson;
 await click("m321-journal-drawer-limit");get("journal-scope-banner");
 assert.deepEqual(calls.at(-1).resource,selected.resource);assert.equal(window.location.searchParams.get("rid"),selected.resource.resource_id);
 await click("journal-clear-scope-btn");assert.equal(calls.at(-1).resource,undefined);assert.equal(window.location.searchParams.has("rid"),false);
 await click("journal-limit-btn");assert.deepEqual(calls.at(-1).resource,selected.resource);
});
test("D • panne de lecture et de tendances, double reprise puis détails à zéro et changement de période",async t=>{
 let n=0;const periods=[];
 const {ui,get,click}=await journal(t,{stubs:{
  recentEvents:async()=>{if(++n===1)throw new Error("lecture impossible");return packet(n===2?[]:[row(4)]);},
  journalTrends:async win=>{periods.push(win);if(periods.length===1)throw new Error("délai");return makeTrends(win,stamp,0);}
 }});
 await click("journal-btn-retry");await click("journal-empty-refresh-btn");assert.equal(n,3);get(inspect);
 await click("journal-btn-retry-2");get("journal-trends-zero-summary");
 await click("journal-trends-show-details");assert.ok(!ui.get("journal-trends-zero-summary"));
 await click("journal-trend-24h");assert.deepEqual(periods,["1h","1h","24h"]);get("journal-trends-zero-summary");
});
test("D • date ancienne, page expirée, retour au début et lecture de la première page ne contenant qu’une nouvelle correspondance",async t=>{
 const reads=[];let gone=false;
 const {ui,get,click,count}=await journal(t,{stubs:{recentEvents:async req=>{
  reads.push(req.cursor??null);if(!req.cursor)return packet([row(2)],"old");
  if(!gone){gone=true;throw new HumanApiError(400,"invalid_cursor","page expirée");}
  return packet([row(2),row(1,{decision:"deny"})]);
 }}});
 await click(older);get("journal-status-page-unavailable-start");await click("journal-newest");
 await click("journal-filter-deny");get("journal-empty-no-events-title");await click("journal-btn-load-older");
 assert.match(count(),/1\/2/);assert.deepEqual(reads,[null,"old",null,"old"]);assert.ok(!ui.get(older));
});
test("D • accès à un événement absent, relecture ciblée après interruption et fermeture de la fiche",async t=>{
 const events=[];
 const {ui,get,click}=await journal(t,{path:"/audit/"+marker(55),stubs:{event:async id=>{
  events.push(id);if(events.length===1)throw new Error("coupure");return packet([row(55)]);
 }}});
 get("journal-event-lookup-notice");await click("journal-event-lookup-retry");assert.deepEqual(events,[marker(55),marker(55)]);
 assert.equal(get(detail).summary.primaryRefId,marker(55));await ui.do(()=>get(detail).onClose());
 assert.equal(get(detail).open,false);assert.equal(window.location.pathname,"/audit");
});
test("D • absence vérifiée à la relecture, abandon de la référence et conservation du filtre de décision",async t=>{
 const {ui,get,click}=await journal(t,{path:"/audit/"+marker(60)+"?decision=deny",stubs:{event:async()=>packet([])}});
 get("journal-event-lookup-notice");await click("journal-event-lookup-dismiss");
 assert.ok(!ui.get("journal-event-lookup-notice"));assert.equal(window.location.pathname,"/audit");
 assert.equal(window.location.searchParams.get("decision"),"deny");
});
test("D • reprise du suivi après absence de curseur puis débordement à 1 001 événements et retour à la tête",async t=>{
 let n=0,publish;const positions=[];
 const {ui,get,click,count}=await journal(t,{stream:true,stubs:{
  recentEvents:async()=>packet([row(1)],null,{live_cursor:++n>1?"live-"+n:null}),
  listen:(req,signal,emit,status)=>{positions.push(req.cursor);publish=emit;status("live");
   return new Promise(resolve=>signal.addEventListener("abort",resolve,{once:true}));}
 }});
 await click("journal-live-reconnect");assert.deepEqual(positions,["live-2"]);
 await ui.do(()=>{for(let batch=0;batch<10;batch++){
  const group=Array.from({length:100},(_,i)=>row(2+batch*100+i));
  publish(packet(group),"part-"+batch);
 }});
 get("journal-status-partial-window-older-rows");assert.match(count(),/1000\/1000/);
 await click("journal-restart-live");assert.match(count(),/1\/1/);assert.deepEqual(positions,["live-2","live-3"]);
});
test("M338-AIG-D027 • le nombre annoncé en lecture assistée doit refléter les deux événements réellement ajoutés",async t=>{
 const {get,click,count}=await journal(t,{stubs:{recentEvents:async req=>req.cursor?packet([row(3),row(2),row(1)]):packet([row(3)],"plus")}});
 await click(older);assert.match(count(),/3\/3/);
 assert.match(textOf(get("journal-live-announcement")),/\b2\b/);
});
test("M338-AIG-D028 • limiter le journal à la ressource A doit retirer ou recharger les résultats de recherche distincts concernant B",async t=>{
 const requests=[];
 const {ui,get,change,click,calls}=await journal(t,{stubs:{events:async req=>{requests.push(req.resource);return packet([row(90)]);}}});
 await change(query,"Projet");await click(submit);assert.match(textOf(get("m321-journal-server-results")),/project-90/);
 await click("journal-limit-btn");get("journal-scope-banner");assert.deepEqual(calls.at(-1).resource,row(3).metadata.resource);
 assert.doesNotMatch(textOf(ui.get("m321-journal-server-results")),/project-90/);
});
