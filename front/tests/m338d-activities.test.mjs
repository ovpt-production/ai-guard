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
import {HumanApiError} from "../src/human-api.ts";
// Read-only fixtures for the activity UI. No external operation or data mutation.
const stamp="2027-01-01T10:00:00Z";
const row=(i,outcome="review",status="not_observed")=>({attempt_id:marker(i),kind:"decision",decision_id:marker(100+i),
 grant_id:null,session_id:marker(200+i),session_label:"Atelier "+i,worker_id:marker(300+i),
 destination:"atelier"+i+".invalid:443",host:"atelier"+i+".invalid",port:443,protocol:"https",outcome,reason:"review",
 policy_source:"default",connection_status:status,connection_failure:null,bytes_up:null,bytes_down:null,duration_ms:null,
 observed_at:stamp,audit_seq:String(i),can_approve:false});
const record=(i,status="active")=>({grant_id:marker(i),source_kind:"policy_scope",selector_kind:"tenant",session_id:null,
 session_label:"Dossier "+i,revision:"3",epoch:"2",status,destinations:[{host:"atelier"+i+".invalid",port:443,protocol:"https"}],
 approver_display_name:"Office",reason:"Exemple",issued_at:stamp,expires_at:"2027-02-01T10:00:00Z",revoked_at:null,can_revoke:false});
async function activity(t,mode="pending",items=[row(1),row(2),row(3,"deny")]){
 window.location=new URL("/egress?tab="+mode,"https://example.invalid/");
 const clicks=[],more=[];
 const props=mode==="grants"?{mode,grants:items,canApprove:false,canRevoke:false,loadedAt:stamp,
   onRefresh:()=>more.push("refresh"),onInspectGrant:item=>clicks.push(item.grant_id)}
  :{mode,attempts:items,canApprove:false,dismissedPendingIds:new Set(),hasMore:true,loadingMore:false,
   onLoadMore:()=>more.push("next"),onInspectAttempt:item=>clicks.push(item.attempt_id)};
 const ui=await renderComponent("components/egress",mode==="grants"?"EgressGrantsPanel":"EgressAttemptsPanel",props,"fr");
 return {...actions(t,ui),clicks,more};
}
test("D • consultation de la file en attente, recherche, état vide filtré et pagination d’une page sans correspondance",async t=>{
 const {ui,get,change,click,clicks,more}=await activity(t);
 await change("egress-pending-search"," atelier2 ");await click("egress-pending-inspect-btn");
 assert.deepEqual(clicks,[marker(2)]);await click("egress-pending-load-more-btn");
 await change("egress-pending-search","absent");await click("egress-pending-empty-load-more-btn");
 await click("egress-attempts-reset-filters-btn");assert.equal(get("egress-pending-search").value,"");
 await ui.change({attempts:[row(4,"deny")]});get("egress-attempts-empty-no-matching-entries-on");
 await click("egress-pending-partial-load-more-btn");assert.deepEqual(more,["next","next","next"]);
});
test("D • journal de consultation, filtres combinés, navigation dans une ligne et passage à la page suivante",async t=>{
 const {ui,get,change,click,clicks,more}=await activity(t,"journal",[row(1,"review"),row(2,"deny"),row(3,"allow","closed")]);
 const count=()=>ui.nodes.filter(x=>x["data-testid"]==="egress-journal-row").length;
 assert.equal(count(),3);await click("egress-journal-outcome-allow");assert.equal(count(),1);
 await change("egress-journal-conn-filter","closed");await change("egress-journal-search","Atelier 3");
 await click("egress-journal-inspect-btn");assert.deepEqual(clicks,[marker(3)]);
 await click("egress-journal-load-more-btn");assert.deepEqual(more,["next"]);
 await change("egress-journal-conn-filter","failed");assert.equal(count(),0);await click("egress-attempts-reset-filters-btn");
 assert.equal(get("egress-journal-conn-filter").value,"all");assert.equal(get("egress-journal-outcome-all")["aria-pressed"],true);
 assert.equal(get("egress-journal-search").value,"");assert.equal(count(),3);
});
test("D • vue en lecture seule, rechercher une ligne, réinitialiser son statut et actualiser la liste avant et après vidage",async t=>{
 const {ui,get,change,click,clicks,more}=await activity(t,"grants",[record(1),record(2,"expired")]);
 await click("egress-grants-filter-expired");await click("egress-grant-inspect-btn");assert.deepEqual(clicks,[marker(2)]);
 await click("egress-grants-filter-pending");get("egress-grants-empty-no-grants-matching-status");
 await click("egress-grants-reset-filter-btn");assert.equal(get("egress-grants-filter-all")["aria-pressed"],true);
 const search="m321-egress-grants-search";
 await change(search,"atelier1");await click("egress-grant-inspect-btn");assert.deepEqual(clicks,[marker(2),marker(1)]);
 await change(search,"");await click("egress-grants-refresh-btn");await ui.change({grants:[]});
 await click("egress-grants-empty-refresh-btn");assert.deepEqual(more,["refresh","refresh"]);
});
test("D • liste distante indisponible puis erreur transitoire, nouvelle lecture de l’onglet et transmission de la ligne affichée au journal",async t=>{
 let n=0,m=0;const nav=[];
 const ctx={...admin(),operations:catalogue({egress_policies_read:organization,egress_attempts_read:organization,egress_grants_read:organization})};
 const empty={items:[],has_more:false,evaluated_at:stamp};
 const api={egressPolicies:async()=>{if(++n===1)throw new HumanApiError(404,"not_found","absent");if(n===2)throw new Error("interrompu");return empty;},
  egressGrants:async()=>empty,egressAttempts:async()=>{if(++m===1)throw new Error("indisponible");return {...empty,items:[row(5)]};}};
 window.location=new URL("https://example.invalid/egress");
 const ui=await renderView("EgressView",{api,context:ctx,principal,refreshSignal:0,capabilities:null,onOpenJournal:x=>nav.push(x)},"fr");
 const {click,get}=actions(t,ui);
 get("egress-title-empty");await click("egress-btn-retry");get("egress-error-alert");await click("egress-btn-retry-2");assert.equal(n,3);
 await click("egress-pole-traffic");await ui.do();assert.equal(get("egress-pole-traffic")["aria-pressed"],true);
 get("egress-tab-error-alert");await click("egress-tab-retry-btn");assert.equal(m,2);assert.ok(!ui.get("egress-tab-error-alert"));
 const panel=()=>ui.nodes.find(x=>x.onInspectAttempt&&x.attempts?.length);
 assert.equal(panel().attempts[0].attempt_id,marker(5));
 await ui.do(()=>panel().onInspectAttempt(panel().attempts[0]));assert.equal(get("egress-inspection-drawer").open,true);
 await click("m321-egress-drawer-open-journal");assert.deepEqual(nav,[row(5).destination]);
 await ui.do(()=>panel().onInspectAttempt(panel().attempts[0]));await ui.do(()=>get("egress-inspection-drawer").onClose());
 assert.equal(get("egress-inspection-drawer").open,false);
});
test("M338-AIG-D033 • un texte sans correspondance dans une liste déjà chargée doit différer de l’absence de toute ligne",async t=>{
 const {ui,get,change}=await activity(t,"grants",[]);
 const empty="egress-grants-empty-title-empty";
 const noData=get(empty).title;
 await ui.change({grants:[record(1)]});get("egress-grant-card");
 await change("m321-egress-grants-search","absent");assert.ok(!ui.get("egress-grant-card"));
 assert.notEqual(ui.get(empty)?.title,noData);
});
