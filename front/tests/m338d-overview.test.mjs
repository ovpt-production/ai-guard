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
const stamp="2027-01-01T10:00:00.000Z";
const {makeSummary,makeTrends,trendsCtx}=await import(harness);
const ready=data=>({status:"ready",coverage:"complete_registry",data});
const prefs="overview-select-refresh-interval";
const key=name=>"overview-btn-"+name;
const pending=key("pending-approvals");
const retry="overview-operator-retry-btn";
const approval=["granted","organization","available"];
const profile=(entries={})=>({...admin(),id:trendsCtx.id,operations:catalogue({resources_read:organization,
 workers_read:tenantScope,memberships_read:organization,summary_read:tenantScope,events_read_metadata:organization,
 usage_read:tenantScope,quota_read:tenantScope,journal_trends_read:organization,...entries})});
const counters=()=>({items:[{status:"pending"},{status:"approved"},{status:"pending"}],malformed_count:1});
function full(win,base=12) {
 const result=makeSummary(win,stamp,base);
 result.mode="administration";
 Object.assign(result.sections,{
  resources:ready({by_kind:{session:"24",agent:"4",sandbox:"3",project:"2"}}),
  memberships:ready({by_state:{active:"8",inactive:"4"},inactive_accounts:"1"}),
  workers:ready({by_state:{running:"4",in_doubt:"3",stopping:"1"},quota_held:"8",groups_complete:true,
    runtime_inventory:"unknown",groups:[{association:"unregistered",runtime_kind:"docker",broker:null,
      by_state:{running:"4",in_doubt:"3",stopping:"1"},quota_held:"8"}]}),
  brokers:ready({by_state:{current:"2",stale:"1"}}),
  quota:ready({max_active_workers:"10",max_cpu_millis:"20000",max_memory_bytes:"5368709120",
    held_workers:"8",held_cpu_millis:"9000",held_memory_bytes:"2147483648"}),
  usage:ready({allocations:"7",duration_ns:"91000000000",cpu_millicore_nanoseconds:"2000000000",
    memory_byte_nanoseconds:"2147483648000000000",method_version:1,billable:false}),
  attention:ready({by_kind:{worker_in_doubt:"10"},has_more:true,
    items:Array.from({length:8},(_,n)=>({kind:"worker_in_doubt",subject_kind:"worker",subject_id:marker(400+n),at:stamp}))})
 });
 return result;
}
function telemetry(win) {
 const trend=makeTrends(win,stamp,0);
 return {version:1,window:win,evaluated_at:stamp,read_receipt:trend.read_receipt,verdicts:{allow:6,deny:2,require_approval:1},
  latency_ms:{p50:23,p95:285,samples:6},buckets:trend.buckets.map(({start_at,end_at},n)=>({start_at,end_at,
   allow:n?0:6,deny:n?0:2,require_approval:n?0:1,count:n?0:9,p50_ms:n?null:23,p95_ms:n?null:285})),
  kill_switches:{active_count:0,total_count:0,recent:[]},
  egress:{blocked_count:3,allowed_count:5,active_grants:0,recent_blocks:[]}};
}
async function dashboard(t,{stubs={},props={},ctx=profile(),lang="fr",path="/overview?period=24h"}={}){
 window.location=new URL(path,"https://example.invalid/");
 const nav=[],counts=[],states=[],recoveries=[],reads=[];
 const api={summary:async win=>{reads.push(win);return full(win);},journalTrends:async win=>makeTrends(win,stamp,1),
 guardTelemetry:async()=>null,pendingApprovals:async()=>counters(),allowReadAfterOperatorAction(){recoveries.push("requested");},...stubs};
 const ui=await renderView("OverviewView",{context:ctx,api,refreshSignal:0,onboardingDismissed:true,
   onNavigate:(...params)=>nav.push(params),onPendingApprovalsCount:x=>counts.push(x),onPendingApprovalsState:x=>states.push(x),
   onBudgetRecovered:()=>recoveries.push("received"),...props},lang);
 return {...actions(t,ui),nav,counts,states,recoveries,reads,api};
}
test("D • contributions des ressources, agents en cours, comptes actifs et navigation détaillée jusqu’au huitième incident",async t=>{
 const {ui,get,click,nav}=await dashboard(t);
 const cards=["decisions-total","registry-workers","users-active","sessions-and-resources"];
 assert.deepEqual(cards.map(k=>get(key(k)).value),["12","5","7","33"]);
 for(const name of cards)await click(key(name));
 await click(key("quotas-allocations-details"));await click("overview-open-journal-btn");
 await click(key("nav-supervision"));assert.ok(!ui.get(key("inspect-item-7")));
 await click(key("button"));assert.equal(get(key("button"))["aria-expanded"],true);
 await click(key("inspect-item-7"));await click(key("button"));assert.ok(!ui.get(key("inspect-item-7")));
 assert.deepEqual(nav,[["journal"],["supervision"],["memberships"],["supervision"],["usage"],["journal"],
  ["supervision"],["supervision",{kind:"worker",id:marker(407)}]]);
 const fleet="overview-fleet-toggle",before=get(fleet)["aria-expanded"];
 await click(fleet);assert.equal(get(fleet)["aria-expanded"],!before);
 await click("overview-freshness-toggle");assert.equal(get("overview-freshness-details").hidden,false);
 await click("overview-freshness-toggle");assert.equal(get("overview-freshness-details").hidden,true);
});
test("D • quatre cartes d’activité avec décompte partiel, latence, libellés de période et destination exacte en anglais",async t=>{
 const {get,click,nav,counts,states}=await dashboard(t,{ctx:profile({launch_approve:approval,egress_policies_read:organization}),
  stubs:{guardTelemetry:async win=>telemetry(win)},lang:"en"});
 assert.deepEqual(counts,[2]);assert.deepEqual(states,[{count:2,malformedCount:1}]);
 assert.equal(get(pending).value,"2+");assert.match(get(pending).sublabel,/1 unreadable/);
 assert.equal(get(key("decisions-total")).value,"9");assert.match(get(key("latency-p95")).value,/285/);
 assert.equal(get(key("latency-p95")).tone,"amber");assert.equal(get(key("egress-blocked")).value,"3");
 for(const id of [key("decisions-total"),key("latency-p95"),pending,key("egress-blocked"),"overview-open-egress-btn"])await click(id);
 assert.deepEqual(nav,[["journal"],["journal"],["approvals"],["egress"],["egress"]]);
});
test("D • guide du jour zéro, état du service et accès direct au catalogue, aux sessions et au simulateur",async t=>{
 let n=0,sim=0;
 const {ui,click,nav}=await dashboard(t,{ctx:profile({egress_policies_read:organization}),
  props:{onboardingDismissed:false,onOpenHealth(){},onOpenEgressWizard(){},onOpenSimulator(){sim++;},onDismissOnboarding(){}},
  stubs:{summary:async win=>makeSummary(win,stamp,0),egressPolicies:async()=>{n++;
   if(n===2)throw new Error("interrupted");return {items:n===3?[]:[{status:"active"}]};}}});
 const guide=()=>ui.nodes.find(x=>x.onOpenSessions);
 assert.equal(guide().egressPolicyStatus,"configured");await ui.do(()=>guide().onOpenSessions());
 await ui.do(()=>guide().onOpenProviders());assert.deepEqual(nav,[["sessions"],["providers"]]);
 await click("open-action-simulator");assert.equal(sim,1);
 await ui.change({refreshSignal:1});assert.equal(guide().egressPolicyStatus,"unknown");
 await ui.change({refreshSignal:2});assert.equal(guide().egressPolicyStatus,"none");
 await ui.change({onboardingDismissed:true,refreshSignal:3});assert.equal(n,3);assert.ok(!guide());
});
test("D • navigation personnelle et historique 24 h, 30 j, 7 j avec cadence manuelle",async t=>{
 const events=new EventTarget();
 t.mock.method(window,"addEventListener",events.addEventListener.bind(events));
 t.mock.method(window,"removeEventListener",events.removeEventListener.bind(events));
 window.dispatchEvent=events.dispatchEvent.bind(events);globalThis.PopStateEvent=Event;
 const requests=[];
 const {ui,click,get,nav,select}=await dashboard(t,{ctx:trendsCtx,stubs:{summary:async win=>{
  requests.push(win);const s=makeSummary(win,stamp,2);s.sections.resources=ready({by_kind:{session:"2"}});return s;}}});
 await click(key("sessions-and-resources"));assert.deepEqual(nav,[["sessions"]]);
 await select(prefs,"120000");assert.equal(get(prefs).value,"120000");await select(prefs,"0");assert.equal(get(prefs).value,"0");
 await click("overview-period-30d");assert.equal(window.location.search,"?period=30d");
 await ui.do(()=>{visit(null,"","/overview?period=7d");events.dispatchEvent(new Event("popstate"));});
 assert.deepEqual(requests,["24h","30d","7d"]);assert.equal(get("overview-period-7d")["aria-pressed"],true);
 await click("overview-open-workspaces-btn");assert.equal(window.location.pathname,"/workspaces");
});
test("D • reprise graduelle après démarrage indisponible, données partielles, panne 503 et rétablissement du compteur",async t=>{
 let n=0;
 const {ui,get,click,recoveries}=await dashboard(t,{stubs:{summary:async win=>{
  n++;if(n===1||n===4)throw new Error("503");
  const s=full(win,100+n);if(n===2)s.sections.workers={status:"unavailable",code:"capacity_exceeded"};return s;}}});
 get("overview-error-fallback");await click("overview-error-retry-btn");
 get("overview-unavailable-sections");assert.equal(get(key("decisions-total")).value,"102");
 await click(key("retry"));assert.ok(!ui.get("overview-unavailable-sections"));
 await ui.change({refreshSignal:1});get("overview-stale-fallback-banner");assert.equal(get(key("decisions-total")).value,"103");
 await click("overview-stale-retry-btn");assert.ok(!ui.get("overview-stale-fallback-banner"));assert.equal(get(key("decisions-total")).value,"105");
 assert.deepEqual(recoveries,["requested","received","requested","received","requested","received"]);
});
test("D • une sonde de reprise bloquée expire et la tentative suivante peut retrouver la synthèse",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});let n=0,probe;
 const {ui,get,click,recoveries}=await dashboard(t,{props:{loadTimeoutMs:20},stubs:{readBudgetStopped:true,summary:async (win,signal)=>{
  n++;if(n===2){probe=signal;return new Promise(()=>{});}return full(win,100+n);}}});
 await click(retry);
 await ui.do(()=>t.mock.timers.tick(40));
 assert.equal(probe.aborted,true);get("overview-stale-fallback-banner");assert.equal(get(retry).loading,false);
 await click(retry);assert.deepEqual(recoveries,["requested","requested","received"]);
 assert.equal(get(key("decisions-total")).value,"103");
});
test("M338-AIG-D008 • contrat de composant hors menu actuel, si les demandes sont la seule lecture proposée, leur reprise ne doit pas annuler le résultat déjà reçu",async t=>{
 const ctx={...profile(),operations:catalogue({launch_approve:approval})};let n=0;
 const {get,click,states,counts,recoveries}=await dashboard(t,{ctx,stubs:{readBudgetStopped:true,pendingApprovals:async()=>{
  if(++n===1)throw new Error("interrupted");return counters();}}});
 assert.equal(states.at(-1).error,true);
 await click(retry);assert.equal(n,2);assert.deepEqual(recoveries,["requested","received"]);
 assert.equal(counts.includes(2),true);assert.deepEqual(states.at(-1),{count:2,malformedCount:1});assert.equal(get(pending).value,"2+");
});
test("M338-AIG-D009 • un changement de période pendant une reprise ne doit pas laisser la commande bloquée",async t=>{
 const wait=deferred();t.mock.timers.enable({apis:["setTimeout"]});let n=0,probe;
 const {ui,get,click}=await dashboard(t,{stubs:{readBudgetStopped:true,summary:async(win,signal)=>{
  n++;if(n===2){probe=signal;return wait.promise;}throw new Error("429");}}});
 get("overview-error-fallback");await click(retry);assert.equal(get(retry).loading,true);
 await click("overview-period-7d");assert.equal(probe.aborted,true);assert.equal(n,3);get("overview-error-fallback");
 await ui.do(()=>wait.reject(new Error("lecture abandonnée")));
 assert.equal(get(retry).loading,false);
});
test("M338-AIG-D010 • une reprise dont la télémétrie expire doit distinguer son état antérieur du nouveau résumé",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});
 let summaries=0,secondary=0,signal;
 const {ui,get,click,recoveries}=await dashboard(t,{props:{loadTimeoutMs:20},stubs:{
  summary:async win=>{if(++summaries===2)throw new Error("503");return full(win,40+summaries);},
  guardTelemetry:async(win,s)=>{if(++secondary===3){signal=s;return new Promise(()=>{});}return telemetry(win);}
 }});
 const decisions=()=>get(key("decisions-total")).value;
 assert.equal(decisions(),"9");
 await ui.change({refreshSignal:1});get("overview-stale-fallback-banner");
 await click("overview-stale-retry-btn");assert.equal(summaries,3);assert.equal(secondary,3);
 assert.deepEqual(recoveries,["requested","received"]);await ui.do(()=>t.mock.timers.tick(40));
 assert.equal(signal.aborted,true);
 const stale=Boolean(ui.get("overview-stale-fallback-banner")||ui.get("overview-status-telemetry-unavailable-the")||ui.get("overview-telemetry-partial"));
 assert.ok(decisions()==="43"||stale,"Contrôle après expiration des sources secondaires. Valeur "+decisions()+", signalement "+stale);
});
