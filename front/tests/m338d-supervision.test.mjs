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
import {adminContext,adminOperations,workersPage,resourcesPage,brokersPage,workerId,brokerId,sessionId,fleetWorker,sessionResource,broker} from "./supervision-fixtures.mjs";
import {consumePendingJournalScope} from "../src/journal-store.ts";
HTMLElement.prototype.contains=function(node){return this===node||this.childNodes.some(child=>child.contains(node));};
HTMLElement.prototype.closest=()=>null;HTMLElement.prototype.querySelector=()=>null;
function relay(n,extra={}){return broker({broker_id:brokerId(n),...extra});}
const panel="supervision-inspection-drawer",search="supervision-search-input",refresh="supervision-manual-refresh";
const check=n=>"supervision-btn-inspect-item-"+workerId(n);
const byBroker=n=>"supervision-btn-inspect-item-2-"+brokerId(n);
const byResource=n=>"supervision-btn-inspect-item-3-"+n;
const more=name=>"supervision-more-"+name;
async function review(t,{path="/supervision",stubs={},props={},lang="fr"}={}){
 window.location=new URL(path,"https://example.invalid/");
 const nav=[],terms=[],events=new EventTarget(),reads=[],recovered=[];
 t.mock.method(window,"addEventListener",events.addEventListener.bind(events));t.mock.method(window,"removeEventListener",events.removeEventListener.bind(events));
 const api={workers:async c=>{reads.push(["w",c]);return workersPage([fleetWorker(1)]);},
 brokers:async c=>{reads.push(["b",c]);return brokersPage([relay(1)]);},resources:async c=>{reads.push(["r",c]);return resourcesPage([sessionResource(1)]);},
 ...stubs};
 const ctx=adminContext(undefined,{operations:adminOperations({configuration_read:tenantScope})});
 const ui=await renderView("SupervisionView",{api,context:ctx,principal,refreshSignal:0,onSearchChange:x=>terms.push(x),
 onNavigate:x=>nav.push(x),onBudgetRecovered:()=>recovered.push("ok"),...props},lang);
 const a=actions(t,ui);const tabs=()=>ui.nodes.find(x=>x.onValueChange&&["workers","brokers","resources"].includes(x.value));
 const selectTab=x=>ui.do(()=>tabs().onValueChange(x));
 const back=path=>ui.do(()=>{visit(null,"",path);events.dispatchEvent(new Event("popstate"));});
 const close=()=>ui.do(()=>a.get(panel).onClose());
 return {...a,api,tabs,selectTab,nav,terms,back,close,reads,recovered};
}
test("D • un point d’attention du tableau de bord ouvre le bon agent et transmet sa session au journal une seule fois",async t=>{
 const {ui,get,click,nav,close}=await review(t,{props:{initialTarget:{kind:"worker",id:workerId(1)}}});
 assert.equal(get(panel).rawJson.worker_id,workerId(1));
 await click("supervision-worker-open-journal");assert.deepEqual(nav,["journal"]);
 assert.deepEqual(consumePendingJournalScope(),{resource:{kind:"session",resource_id:sessionId(1)}});
 assert.equal(consumePendingJournalScope(),null);
 await close();assert.equal(get(panel).open,false);await click(check(1));assert.equal(window.location.searchParams.get("dk"),"worker");
 assert.equal(window.location.searchParams.get("di"),workerId(1));await close();assert.equal(window.location.searchParams.get("di"),null);
});
test("D • trois paginations indépendantes avec interruption puis reprise du curseur des ressources",async t=>{
 const reads=[];let n=0;
 const {ui,get,click,selectTab,tabs,nav,close}=await review(t,{stubs:{
  workers:async cursor=>{reads.push(["w",cursor]);return cursor?workersPage([fleetWorker(2)]):workersPage([fleetWorker(1)],{next_cursor:"w2",has_more:true});},
  brokers:async cursor=>{reads.push(["b",cursor]);return cursor?brokersPage([relay(2)]):brokersPage([relay(1)],{next_cursor:"b2",has_more:true});},
  resources:async cursor=>{reads.push(["r",cursor]);if(cursor&&++n===1)throw new Error("interruption");
   return cursor?resourcesPage([sessionResource(2)]):resourcesPage([sessionResource(1)],{next_cursor:"r2",has_more:true});}
 }});
 await click(more("workers"));get(check(2));assert.ok(!ui.get(more("workers")));
 await selectTab("brokers");assert.equal(tabs().value,"brokers");assert.equal(window.location.search,"?tab=brokers");
 await click(more("brokers"));await click(byBroker(2));assert.equal(get(panel).rawJson.broker_id,brokerId(2));
 await click("m321-supervision-open-config");assert.equal(get(panel).open,false);
 await selectTab("resources");await click(more("resources"));assert.ok(!ui.get(byResource(1)));
 await click(more("resources"));await click(byResource(1));assert.equal(get(panel).rawJson.resource.resource_id,sessionId(2));
 await click("m321-supervision-open-journal");assert.equal(get(panel).open,false);
 assert.deepEqual(nav,["configuration","journal"]);assert.deepEqual(reads.slice(3),[["w","w2"],["b","b2"],["r","r2"],["r","r2"]]);
});
test("D • navigation sur les liens directs de broker et de ressource, absence explicite puis suppression de la référence introuvable",async t=>{
 const {ui,get,tabs,back,click,close,terms}=await review(t,{path:"/supervision?dk=broker&di="+brokerId(1)});
 assert.equal(get(panel).rawJson.broker_id,brokerId(1));assert.equal(tabs().value,"brokers");await close();
 await back("/supervision?dk=resource&di=session%3A"+sessionId(1));assert.equal(tabs().value,"resources");
 assert.equal(get(panel).rawJson.resource.resource_id,sessionId(1));await close();
 await back("/supervision?dk=resource&di=session%3A"+sessionId(404));get("supervision-url-detail-missing");
 await click("supervision-url-detail-clear");assert.ok(!ui.get("supervision-url-detail-missing"));assert.equal(window.location.searchParams.get("dk"),null);
 await back("/supervision?tab=brokers&q=Équipe");assert.equal(terms.at(-1),"Équipe");assert.equal(get(search).value,"Équipe");
});
test("D • reprise de la source indisponible, vues vide agents et brokers, raccourcis et nouvelle lecture générale",async t=>{
 const {ui,get,click,selectTab,nav,reads,api}=await review(t,{stubs:{
  workers:async()=>{throw new Error("interrompu");},brokers:async()=>brokersPage([])
 }});
 api.workers=async()=>workersPage([]);await click("supervision-retry-btn");assert.ok(!ui.get("supervision-retry-btn"));
 await click("supervision-goto-sessions");await selectTab("brokers");await click("supervision-btn-view-configuration");
 assert.deepEqual(nav,["/workspaces?tab=sessions","configuration"]);const n=reads.length;
 await click(refresh);assert.equal(reads.length,n+1);
});
test("D • la reprise opérateur sonde le registre visible avant la relance complète et conserve le filtre local",async t=>{
 const {ui,get,change,click,api,reads,recovered,selectTab}=await review(t,{stubs:{readBudgetStopped:true}});
 await selectTab("resources");await change(search,"session");
 const n=reads.length;api.allowReadAfterOperatorAction=()=>{api.readBudgetStopped=false;};
 await click("supervision-budget-resume");assert.ok(!ui.get("supervision-budget-banner"));
 assert.deepEqual(recovered,["ok"]);assert.deepEqual(reads.slice(n),[["r",null],["w",null],["b",null],["r",null]]);
 assert.equal(get(search).value,"session");await click("supervision-reset-filters-btn");assert.equal(get(search).value,"");
});
test("D • la cadence actualise le détail ouvert des agents puis des brokers sans relire les ressources",async t=>{
 t.mock.timers.enable({apis:["setInterval"]});
 let w=0,b=0;
 const {ui,get,click,reads,selectTab,close}=await review(t,{stubs:{
  workers:async()=>workersPage([fleetWorker(1,{revision:String(++w)})]),
  brokers:async()=>{if(++b===3)throw new Error("interrompu");return brokersPage([relay(1,{heartbeat_revision:String(b)})]);}
 }});
 await click("supervision-cadence-30000");await click(check(1));
 assert.equal(get(panel).rawJson.revision,"1");await ui.do(()=>t.mock.timers.tick(30000));assert.equal(get(panel).rawJson.revision,"2");
 await close();await selectTab("brokers");await click(byBroker(1));assert.equal(get(panel).rawJson.heartbeat_revision,"2");
 await ui.do(()=>t.mock.timers.tick(30000));get("supervision-retry-btn");
 await ui.do(()=>t.mock.timers.tick(30000));assert.equal(get(panel).rawJson.heartbeat_revision,"4");assert.ok(!ui.get("supervision-retry-btn"));
 await click("supervision-cadence-0");await ui.do(()=>t.mock.timers.tick(60000));assert.deepEqual([w,b,reads.length],[4,4,1]);
});
test("M338-AIG-D019 • un retour sur une référence introuvable ne doit pas laisser ouvert le détail de la cible précédente",async t=>{
 const {get,click,back}=await review(t);
 await click(check(1));assert.equal(get(panel).rawJson.worker_id,workerId(1));
 await back("/supervision?tab=brokers&dk=broker&di="+brokerId(404));
 get("supervision-url-detail-missing");assert.equal(window.location.searchParams.get("di"),brokerId(404));
 assert.equal(get(panel).open,false);
});
test("M338-AIG-D020 • réinitialiser une recherche provenant d’un lien ne doit pas la réappliquer au rechargement",async t=>{
 const {ui,get,click,terms,api}=await review(t,{path:"/supervision?tab=brokers&q=aucun"});
 assert.equal(get(search).value,"aucun");assert.deepEqual(terms,["aucun"]);
 await click("supervision-reset-filters-btn");assert.equal(get(search).value,"");assert.equal(terms.at(-1),"");
 assert.equal(window.location.searchParams.get("tab"),"brokers");
 const fresh=await renderView("SupervisionView",{api,context:adminContext(),principal,refreshSignal:0},"fr");
 t.after(()=>fresh.close());assert.equal(fresh.get(search).value,"");
});
