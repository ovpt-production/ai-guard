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
function workshop(i,state="RUNNING",patch={}){
 const id=marker(i),now=Math.floor(Date.now()/1000);
 return {
  schema_version:"aifm.persistent-workspace.v1",workspace_id:id,installation_id:uuid,tenant_id:secondUuid,
  owner_principal_id:"fixture",owner_display_name:"Office",label:"Atelier "+i,
  state,generation:1,runtime_kind:"kubernetes",image_digest:"fixture",image_ref:"fixture",
  volume_name:"volume-"+i,workload_name:"atelier-"+i,ui_base_path:"/ui-proxy/workspaces/"+id,
  resources:{cpu_millicores:750,memory_mib:1024,storage_gib:3,pids_limit:16},
  idle_sleep_secs:600,ttl_secs:86400,storage_bytes_used:0,created_at:now-7200,
  updated_at:now-500,last_active_at:now-400,expires_at:now+3600,...patch,
 };
}
async function fleet(t,rows=[],options={}){
 const events=[],notifications=[];
 let busy=false;
 for(const type of ["success","info","error"])t.mock.method(noopToast,type,(...args)=>notifications.push([type,...args]));
 const api={
   listPersistentWorkspaces:async signal=>{
    events.push(["read"]);
    if (busy) throw new TypeError("indisponible");
    return Object.assign([...rows],{can_start:true,can_sync_skills:true});
   },
   syncPersistentWorkspaceSkills:async id=>{events.push(["sync",id]);return {workspace_id:id,status:"queued_for_next_start",synced_at:new Date().toISOString()};},
   pausePersistentWorkspace:async id=>{events.push(["pause",id]);return {...rows.find(row=>row.workspace_id===id),state:"PAUSED"};},
 };
 const props={api,context:admin(),principal,capabilities:null,refreshSignal:0,routeQuery:{},
  onNavigate:route=>events.push(["nav",route]),
  onOpenWorkspaceLaunch:id=>events.push(["launch",id]),onOpenWorkspaceDetail:id=>events.push(["detail",id]),
  onOpenProvisionWizard:()=>events.push(["new"]),onBackToWorkspaces:()=>events.push(["back"]),...options};
 const ui=await renderView("WorkspacesView",props,"fr");
 await ui.do();
 return {...actions(t,ui),api,events,notifications,setUnavailable:v=>{busy=v;}};
}
test("personal workshop primary and secondary actions preserve the correct identity after expansion",async t=>{
 const rows=Array.from({length:10},(_,i)=>workshop(i+1,i===3?"PAUSED":"RUNNING"));
 const {ui,get,click,events}=await fleet(t,rows,{context:context()});
 await click("workspace-open-unleash-btn");
 await click("workspaces-btn-view-details");
 assert.deepEqual(events.slice(-2),[["launch",uuid],["detail",uuid]]);
 assert.equal(ui.get("workspaces-btn-details-item-8"),undefined);
 await click("personal-other-load-more");
 await click("workspaces-btn-on-open-workspace-launch-item-8");
 await click("workspaces-btn-details-item-8");
 assert.deepEqual(events.slice(-2),[["launch",marker(10)],["detail",marker(10)]]);
 await click("m321-personal-tab-blocks");
 assert.equal(get("m321-personal-tab-blocks")["aria-pressed"],true);
 await click("personal-tab-workspace");
 assert.equal(get("personal-tab-workspace")["aria-pressed"],true);
 await click("workspaces-btn-refresh");
 assert.equal(events.at(-1)[0],"read");
 await ui.change({selectedWorkspaceId:marker(7)});
 await click("workspaces-btn-back-to-my-spaces");
 assert.deepEqual(events.at(-1),["back"]);
});

test("personal first-use refresh distinguishes no record, first record, disabled mode and sessions fallback",async t=>{
 const rows=[];
 const {ui,get,click}=await fleet(t,rows,{context:context()});
 assert.ok(get("user-workspace-empty"));
 rows.push(workshop(2));
 await click("workspaces-btn-refresh-2");
 assert.ok(get("user-workspace-hero"));
 rows.length=0;
 await ui.change({aifmMode2Enabled:false,refreshSignal:1});
 assert.ok(get("workspace-service-unavailable"));
 await click("workspaces-btn-open-my-ai-sessions");
 assert.equal(get("personal-tab-sessions")["aria-pressed"],true);
});

test("administration handles an unavailable first read, empty state, refresh failure, retry and new workspace",async t=>{
 let fail=true;
 const calls=[];
 const options={api:{async listPersistentWorkspaces(){
  calls.push("read");
  if(fail)throw new TypeError("indisponible");
  return [];
 }}};
 const {ui,get,click,events}=await fleet(t,[],options);
 assert.ok(get("workspaces-load-error"));
 fail=false;
 await click("workspaces-btn-retry-2");
 assert.ok(get("admin-workspaces-empty"));
 await click("admin-workspaces-empty-policies-btn");
 assert.deepEqual(events.at(-1),["nav","policies"]);
 await click("admin-workspaces-empty-refresh-btn");
 assert.equal(calls.length,3);
 await click("m321-workspaces-provision-btn");
 assert.deepEqual(events.at(-1),["new"]);
 fail=true;
 await click("workspaces-btn-refresh-3");
 assert.ok(get("workspaces-btn-retry"));
 fail=false;
 await click("workspaces-btn-retry");
 assert.equal(ui.get("workspaces-btn-retry"),undefined);
 await ui.change({aifmMode2Enabled:false});
 await click("workspaces-btn-view-cli-sessions");
 assert.equal(get("workspaces-tab-sessions")["aria-pressed"],true);
 await click("workspaces-tab-fleet");
 assert.equal(get("workspaces-tab-fleet")["aria-pressed"],true);
});

test("administration paginates, searches, opens a row and links to the same Airgap workspace",async t=>{
 window.location=new URL("https://ai-guard.airgap.demo.ovpt.ai/workspaces");
 const rows=Array.from({length:22},(_,i)=>workshop(i+1,"RUNNING",{data_workspace_slug:"atelier-"+(i+1)}));
 const {ui,get,click,change,events}=await fleet(t,rows);
 await click("fleet-page-next");
 assert.ok(get("workspace-launch-"+marker(21)));
 await click("fleet-page-prev");
 assert.equal(ui.get("workspace-launch-"+marker(21)),undefined);
 await change("workspaces-search-input","Atelier 22");
 assert.equal(window.location.searchParams.get("q"),"Atelier 22");
 assert.ok(get("workspace-launch-"+marker(22)));
 await click("workspaces-btn-button-item-"+marker(22));
 await click("workspace-launch-"+marker(22));
 assert.deepEqual(events.slice(-2),[["detail",marker(22)],["launch",marker(22)]]);
 await click("workspace-row-inspect-"+marker(22));
 assert.equal(get("workspace-inspection-drawer").open,true);
 const link=new URL(get("m321-ws-drawer-open-unleash").href);
 assert.equal(link.hostname,"unleash.airgap.demo.ovpt.ai");
 assert.equal(link.searchParams.get("ws"),"atelier-22");
 await ui.do(()=>get("workspace-inspection-drawer").onClose());
 assert.equal(get("workspace-inspection-drawer").open,false);
 await click("workspace-row-sync-"+marker(22));
 assert.deepEqual(events.at(-1),["sync",marker(22)]);
 await click("workspaces-tab-sessions");
 assert.equal(get("workspaces-tab-sessions")["aria-pressed"],true);
});

test("administration detail actions, cancellation and missing-record recovery",async t=>{
 const {ui,get,click,change,events}=await fleet(t,[workshop(1)],{selectedWorkspaceId:uuid});
 await click("workspace-detail-open-btn");
 await click("workspace-sync-skills-btn");
 assert.deepEqual(events.slice(-2),[["launch",uuid],["sync",uuid]]);
 await click("workspace-detail-inspect-btn");
 assert.equal(get("workspace-inspection-drawer").rawJson.workspace_id,uuid);
 await ui.do(()=>get("workspace-inspection-drawer").onClose());
 await click("workspace-detail-pause-btn");
 assert.equal(get("ws-pause-dialog").open,true);
 await ui.do(()=>get("ws-pause-dialog").onClose());
 await click("workspace-detail-kill-btn");
 await change("ws-kill-reason-input","Annuler le brouillon");
 assert.equal(get("ws-kill-reason-input").value,"Annuler le brouillon");
 await change("ws-kill-remove-volume",true);
 assert.equal(get("ws-kill-remove-volume").checked,true);
 await ui.do(()=>get("ws-kill-dialog").onClose());
 assert.equal(get("ws-kill-dialog").open,false);
 assert.equal(events.length,3);
 await click("workspaces-btn-back-to-workspaces-fleet");
 assert.deepEqual(events.at(-1),["back"]);
 await ui.change({selectedWorkspaceId:secondUuid});
 await click("workspace-not-found-back-btn");
 assert.deepEqual(events.slice(-2),[["back"],["back"]]);
});

test("M338-AIG-D001 | a confirmed newer generation must invalidate the old inspection drawer",async t=>{
 const rows=[workshop(1)];
 const {ui,get,click}=await fleet(t,rows);
 await click("workspace-row-inspect-"+uuid);
 assert.equal(get("workspace-inspection-drawer").rawJson.generation,1);
 rows[0]=workshop(1,"PAUSED",{generation:2});
 await ui.change({refreshSignal:1});
 await ui.do();
 assert.equal(ui.get("workspace-row-pause-"+uuid),undefined);
 const drawer=get("workspace-inspection-drawer");
 assert.ok(!drawer.open||drawer.rawJson.generation===2,
  "row is paused at generation 2 but drawer still reports "+drawer.rawJson.state+" at generation "+drawer.rawJson.generation);
});
test("M338-AIG-D002 | returning to a cleared inspection link must reopen the drawer",async t=>{
 const {ui,get}=await fleet(t,[workshop(1)],{inboundInspect:uuid});
 const drawer=()=>get("workspace-inspection-drawer");
 assert.ok(drawer().open);
 await ui.do(()=>drawer().onClose());
 await ui.change({inboundInspect:null,routeQuery:{}});
 assert.equal(drawer().open,false);
 await ui.change({inboundInspect:uuid,routeQuery:{inspect:uuid}});
 assert.equal(drawer().open,true);
});
test("D • un second dialogue de ligne démarre sans les options abandonnées sur la ligne précédente",async t=>{
 const {ui,get,click,change,events}=await fleet(t,[workshop(1),workshop(2)]);
 await click("workspace-row-kill-"+uuid);await change("ws-kill-reason-input","brouillon");await change("ws-kill-remove-volume",true);
 await ui.do(()=>get("ws-kill-dialog").onClose());await click("workspace-row-kill-"+secondUuid);
 assert.equal(get("ws-kill-reason-input").value,"");assert.equal(get("ws-kill-remove-volume").checked,false);
 await ui.do(()=>get("ws-kill-dialog").onClose());assert.deepEqual(events,[["read"]]);
});
test("M338-AIG-D025 • la date proposée après une lecture interrompue ne doit pas introduire de details dans un paragraphe",async t=>{
 const {ui,get,click,setUnavailable}=await fleet(t,[workshop(1)]);
 const nodes=root=>[root,...root.childNodes.flatMap(nodes)];
 const find=attr=>nodes(ui.host).find(x=>x.getAttribute("data-testid")===attr);
 assert.ok(!find("workspaces-stale-banner"));setUnavailable(true);await click("workspaces-btn-refresh-3");
 const alert=find("workspaces-stale-banner");assert.ok(alert);get("workspaces-btn-retry");
 const disclosure=nodes(alert).find(n=>n.getAttribute("data-testid")==="relative-time-disclosure");
 assert.ok(disclosure);
 const ancestors=[];for(let p=disclosure.parentNode;p&&p!==alert;p=p.parentNode)ancestors.push(p.localName);
 assert.equal(ancestors.includes("details")&&ancestors.includes("p"),false);
});
