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
import {identity} from "./human-fixtures.mjs";
const now="2027-01-01T10:00:00Z";
const field=name=>"m321-provision-"+name;
const checkbox=index=>"suite-provision-wizard-input-checkbox-item-"+index;
const submit="m321-suite-provision-submit";
async function provision(t){
 const calls=[],received=[],closed=[];
 const api={suiteProvisionWorkspace:async x=>{calls.push(x);
  return {...x,version:1,receipt_id:"receipt-1",replayed:true,audited_at:now,audit_event_id:marker(900),
   results:x.apps.map(app=>({app,status:"provisioned",resource_id:app+"-ws-1"}))};}};
 const ui=await renderComponent("components","SuiteProvisionWizardModal",{api,open:true,onProvisioned:x=>received.push(x),
 onClose:()=>closed.push(true)},"fr");
 return {...actions(t,ui),calls,received,closed};
}
const ephemeral=(i,status="RUNNING",patch={})=>({operation_id:marker(i),mission_id:marker(i+20),workflow:"aifm-ephemeral-unleash",
 profile:"k8s-restricted",display_status:status,raw_state:status.toLowerCase(),generation:1,policy_generation:1,
 isolation:{runtime_class:"example",namespace:"office",cluster_id:"fixture"},
 residual_pods:0,terminal:status==="DESTROYED",cleanup_confirmed:status==="DESTROYED",resources_absent:status==="DESTROYED",
 quota_held:status!=="DESTROYED",created_at:1798800000,observed_at:1798800100,expires_at:1800000000,job_name:"office-"+i,
 data_workspace_slug:"office-"+i,data_workspace_id:marker(i+40),...patch});
const dataset=(items=[ephemeral(1),ephemeral(2,"AWAITING_APPROVAL",{approval_checkpoint:{approval_request_id:marker(22)}}),ephemeral(3,"DESTROYED")])=>({
 enabled:true,items,active_count:items.filter(i=>i.display_status==="RUNNING").length,
 awaiting_approval_count:items.filter(i=>i.display_status==="AWAITING_APPROVAL").length,destroyed_count:items.filter(i=>i.terminal).length,
 residual_count:0});
const drawer="ephemeral-sandbox-inspection-drawer";
async function activities(t,{path="/workspaces?tab=sessions",props={}}={}){
 window.location=new URL(path,"https://example.invalid/");
 const nav=[],reads=[],listeners=new EventTarget();
 t.mock.method(window,"addEventListener",listeners.addEventListener.bind(listeners));t.mock.method(window,"removeEventListener",listeners.removeEventListener.bind(listeners));
 const ui=await renderComponent("components","EphemeralSandboxesPanel",{data:dataset(),loading:false,readFailed:false,busyIds:new Set(),
 canStop:false,canApprove:true,locale:"fr",onRefresh:()=>reads.push(true),onNavigateApprovals:x=>nav.push(x),...props},"fr");
 const back=path=>ui.do(()=>{visit(null,"",path);listeners.dispatchEvent(new Event("popstate"));});
 const count=()=>ui.nodes.filter(x=>x["data-testid"]==="ephemeral-sandbox-card").length;
 return {...actions(t,ui),nav,reads,back,count};
}
test("D • interruption au choix d’espace, deux boutons de reprise et disparition de l’offre localement échue après cinq secondes",async t=>{
 const refreshes=[],resumed=[];let clock=Date.now();t.mock.method(Date,"now",()=>clock);t.mock.timers.enable({apis:["setInterval"]});
 const ctx={...context(),expires_at:new Date(clock+4500).toISOString()};
 const empty={...identity(),contexts:[]},filled={...identity(),contexts:[ctx,admin()]};
 const ui=await renderView("ContextsView",{identity:empty,activeContextId:null,loading:true,
  onSelect(){},onRefreshIdentity:()=>refreshes.push(true),
  interruptedResume:{viewLabel:"Mon atelier",isEquivalent:x=>x.mode==="personal",onResume:x=>resumed.push(x.id)}},"fr");
 const {get,click}=actions(t,ui);get("contexts-loading");await ui.change({loading:false,error:"indisponible"});
 await click("contexts-retry-btn");await ui.change({identity:filled});await click("contexts-btn-retry");
 assert.equal(refreshes.length,2);await ui.change({error:null});await click("context-resume-personal");
 assert.deepEqual(resumed,[ctx.id]);assert.ok(!ui.get("context-resume-administration"));
 clock+=5000;await ui.do(()=>t.mock.timers.tick(5000));assert.ok(!ui.get("context-resume-personal"));
 get("contexts-badge-expired-item-"+ctx.id);
});
test("D • le retour interrompt le réveil d’un atelier et l’étape de résolution suivante ne relance jamais une instance expirée",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});
 const reads=[],wakes=[],returns=[];
 let waiting;
 const api={persistentWorkspaceReadiness:async (id,signal)=>{
  reads.push(id);if(id===uuid){waiting=signal;return {state:"PAUSED",expired:false,ready:false};}
  return {state:"PAUSED",expired:true,ready:false};
 },startPersistentWorkspace:async id=>wakes.push(id),ensurePersonalWorkspace:async()=>({workspace_id:secondUuid})};
 const ui=await renderView("WorkspaceLaunchView",{workspaceId:uuid,api,initialPollDelayMs:100,maxWaitMs:2000,onBack:()=>returns.push(true)},"fr");
 const {get,click}=actions(t,ui);assert.deepEqual(wakes,[uuid]);await click("workspace-launch-back-btn");
 assert.deepEqual(returns,[true]);await ui.change({workspaceId:undefined});assert.equal(waiting.aborted,true);
 await ui.do(()=>t.mock.timers.tick(2000));assert.deepEqual(reads,[uuid,secondUuid]);assert.deepEqual(wakes,[uuid]);
 assert.equal(get("workspace-launch-view")["data-launch-outcome"],"expired");assert.ok(!ui.get("workspace-launch-retry-btn"));
});
test("D • après une lecture interrompue, distinguer chaque famille temporaire, croiser les filtres et retrouver toutes les activités",async t=>{
 const {ui,get,click,count,reads}=await activities(t,{props:{readFailed:true}});
 get("ephemeral-sandboxes-error");await click("ephemeral-sandboxes-btn-on-refresh");assert.equal(reads.length,1);
 await ui.change({readFailed:false});assert.equal(count(),3);
 await click("ephemeral-ws-filter-office-1");assert.equal(count(),1);
 await click("ephemeral-filter-awaiting");assert.equal(count(),0);get("ephemeral-sandboxes-empty");
 await click("ephemeral-reset-filters-btn");assert.equal(count(),3);
 await click("ephemeral-ws-filter-office-3");get("ephemeral-destruction-proof");
 await click("ephemeral-ws-filter-all");assert.equal(count(),3);assert.equal(window.location.search,"?tab=sessions");
});
test("D • détail temporaire, suppression et réapparition d’un élément, retour et abandon d’une cible inconnue",async t=>{
 const {ui,get,click,back}=await activities(t);
 await click("ephemeral-sandbox-inspect-btn");assert.equal(get(drawer).rawJson.operation_id,uuid);
 await ui.change({data:dataset([ephemeral(2)])});get("ephemeral-inspect-missing-notice");assert.equal(get(drawer).open,false);
 await ui.change({data:dataset([ephemeral(1,"DESTROYED")])});assert.equal(get(drawer).rawJson.display_status,"DESTROYED");
 await ui.do(()=>get(drawer).onClose());assert.equal(get(drawer).open,false);
 await back("/workspaces?eph_inspect="+uuid);assert.equal(get(drawer).open,true);
 await back("/workspaces?eph_inspect="+marker(99));get("ephemeral-inspect-missing-notice");
 await click("ephemeral-inspect-missing-back-btn");assert.ok(!ui.get("ephemeral-inspect-missing-notice"));
 assert.equal(window.location.searchParams.has("eph_inspect"),false);
});
test("D • le détail d’une demande utilise les mêmes références que la confirmation locale et bloque son bouton en vol",async t=>{
 const hold=deferred(),calls=[];
 const {ui,get,click,nav}=await activities(t,{props:{onInlineApprove:async id=>{calls.push(id);return hold.promise;}}});
 await click("ephemeral-filter-awaiting");await click("ephemeral-sandbox-approve-btn");
 assert.deepEqual(nav,[{approvalRequestId:marker(22),dataWorkspaceId:marker(42)}]);
 const id="m321-sandbox-inline-approve";await click(id);assert.equal(get(id).disabled,true);
 await ui.do(()=>hold.resolve());assert.equal(get(id).disabled,false);assert.deepEqual(calls,[marker(22)]);
});
test("D • création locale d’un atelier Airgap avec noms choisis, liste d’applications vide et reprise sur une seule application",async t=>{
 const {ui,get,click,change,calls,received,closed}=await provision(t);
 await change(field("name"),"Équipe Nord");await change(field("slug"),"Équipe Sud");
 await change(field("idp-group"),"  Groupe test  ");await change(field("profile"),"airgap");
 await change(field("name"),"Équipe terrain");
 assert.equal(get(field("slug")).value,"equipe-sud");assert.equal(get(field("idp-group")).value,"  Groupe test  ");
 for(let i=0;i<5;i++)await change(checkbox(i),false);
 assert.equal(get(submit).disabled,true);await change(checkbox(4),true);await click(submit);
 assert.equal(calls.length,1);const entry=calls[0];
 assert.deepEqual([entry.slug,entry.display_name,entry.idp_group,entry.security_profile,entry.apps],["equipe-sud","Équipe terrain","Groupe test","airgap",["unleash"]]);
 get("suite-provision-wizard-badge-provision-replayed");assert.equal(received[0].slug,"equipe-sud");
 await ui.do(()=>get("m321-suite-provision-modal").onClose());assert.deepEqual(closed,[true]);
});
test("M338-AIG-D031 • le groupe proposé automatiquement doit suivre le slug choisi tant que le groupe reste intact",async t=>{
 const {get,change}=await provision(t);
 await change(field("name"),"Équipe Nord");assert.equal(get(field("idp-group")).value,"/ovpt/ws/equipe-nord/member");
 await change(field("slug"),"equipe-sud");assert.equal(get(field("slug")).value,"equipe-sud");
 assert.equal(get(field("idp-group")).value,"/ovpt/ws/equipe-sud/member");
});
