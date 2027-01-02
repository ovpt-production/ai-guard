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
const stamp="2027-01-01T10:00:00Z";
const first="gpt-6-luna",other="claude-haiku-5-5";
const model=(id,defaultModel=first)=>({id,display_name:id===first?"Luna":"Haiku",provider:"catalogue",status:"active",
 capabilities:["text","streaming"],context_window:16384,context_window_declared:true,
 capabilities_declared:true,model_source:"live_discovered",allowed_by_policy:true,is_default:id===defaultModel});
const cataloguePage=(models=[model(first),model(other)])=>({version:1,source:"c14_gateway_live",fetched_at:stamp,
 default_model_id:first,policy_allowed_model_ids:["*"],models});
const policy=(patch={})=>({version:1,tenant_id:"office",can_manage:true,can_sync_skills:true,is_default:false,
 updated_at:stamp,updated_by:"Office",policy:{instance_lifecycle_mode:"persistent",default_storage_mib:384,
 default_idle_sleep_secs:3600,default_model_id:first,allowed_model_ids:["*"],aifm_skills_auto_sync:true,...patch}});
function observe(t) {
 const list=[];
 for(const type of ["success","info","error"])t.mock.method(noopToast,type,(...args)=>list.push([type,...args]));
 return list;
}
function row(i,state){return {workspace_id:marker(i),state,label:"Space "+i,owner_display_name:"Office",
 resources:{cpu_millicores:750,memory_mib:2048,storage_gib:3,pids_limit:16},
 last_active_at:1800000000,expires_at:1900000000};}
async function policies(t,options={}){
 const changes=[],notices=observe(t),sync=[];
 let current=policy();
 const api={context:admin(),enterpriseWorkspacePolicy:async()=>current,enterpriseModels:async()=>cataloguePage(),
  listPersistentWorkspaces:async()=>[],updateEnterpriseWorkspacePolicy:async draft=>{
   changes.push(draft);current=policy(draft);return current;
  },syncPersistentWorkspaceSkills:async id=>{sync.push(id);return {workspace_id:id,status:"queued_for_next_start",synced_at:stamp};},
  ...options};
 const ui=await renderView("PoliciesAdminView",{api,refreshSignal:0},"fr");
 await ui.do();
 const a=actions(t,ui);
 const save=()=>ui.do(()=>{void a.get("policies-admin-form-default-policy-for").onSubmit({preventDefault(){}});});
 const toggle=(id,value)=>ui.do(()=>a.get(id).onCheckedChange(value));
 return {...a,api,toggle,save,changes,notices,sync,setPolicy:x=>{current=x;}};
}

test("change lifecycle, size, model, automatic updates and idle time in one draft, then save and reread it",async t=>{
 const {ui,get,change,select,click,toggle,save,changes}=await policies(t);
 await change("policies-admin-input-instance-lifecycle-mode-item-ephemeral",true);
 await change("policy-storage-slider","310");
 assert.equal(get("policy-storage-number-input").value,"310");
 await click("policy-storage-preset-512");assert.equal(get("policy-storage-number-input").value,"512");
 await change("policy-storage-number-input","410");
 await ui.do(()=>get("policy-storage-number-input").onBlur());
 await select("policy-idle-sleep-select","1800");
 await toggle("policies-admin-switch-allow-all-catalog-models",false);
 await select("policy-default-model-select",other);
 assert.equal(get("policy-model-checkbox-"+other).checked,true);
 await change("policy-model-checkbox-"+first,false);
 await toggle("policies-admin-switch-automatic-aifm-skills-sync",false);
 await ui.locale("en");
 await save();
 assert.deepEqual(changes,[{instance_lifecycle_mode:"ephemeral",default_storage_mib:410,default_idle_sleep_secs:1800,
   allowed_model_ids:[other],default_model_id:other,aifm_skills_auto_sync:false}]);
 await click("policies-refresh-btn");
 assert.equal(get("policy-default-model-select").value,other);
 assert.equal(get("policy-storage-number-input").value,"410");
 assert.equal(ui.get("policy-dirty-badge"),undefined);
});

test("cancel refresh, reload a newer server value and discard local edits",async t=>{
 const {ui,get,change,click,setPolicy}=await policies(t);
 await change("policy-storage-number-input","300");
 await click("policies-refresh-btn");
 assert.equal(get("policy-discard-confirm").open,true);
 await ui.do(()=>get("policy-discard-confirm").onClose());
 assert.equal(get("policy-storage-number-input").value,"300");
 setPolicy(policy({default_storage_mib:444}));
 await ui.change({refreshSignal:1});
 assert.ok(get("policy-server-updated-banner"));
 await click("policy-apply-server-btn");
 assert.equal(get("policy-storage-number-input").value,"444");
 await change("policy-storage-number-input","400");
 await click("policy-reset-draft-btn");
 assert.equal(get("policy-storage-number-input").value,"444");
 await change("policy-storage-number-input","400");
 await click("policies-refresh-btn");
 setPolicy(policy({default_storage_mib:427}));
 await ui.do(()=>get("policy-discard-confirm").onConfirm());
 assert.equal(get("policy-storage-number-input").value,"427");
});

test("recover policy, catalogue and workshop list separately and show confirmed sync receipts",async t=>{
 let fail=true;
 const {ui,get,api,click,sync}=await policies(t,{enterpriseWorkspacePolicy:async()=>{if(fail)throw new TypeError("indisponible");return policy();},
  enterpriseModels:async()=>{if(fail)throw new TypeError("indisponible");return cataloguePage();},
  listPersistentWorkspaces:async()=>{if(fail)throw new TypeError("indisponible");return [row(1,"RUNNING"),row(2,"PAUSED"),row(3,"KILLED")];}});
 assert.ok(get("policy-load-error"));
 fail=false;
 await click("policy-retry-btn");
 await click("policy-models-retry-btn");
 await click("policy-workspaces-error-retry-btn");
 assert.equal(get("policy-default-model-select").value,first);
 await click("policy-sync-skills-btn-"+uuid);
 assert.ok(get("policy-sync-status-"+uuid));
 await click("policy-workspaces-retry-btn");
 await click("m321-policy-sync-all-aifm");
 assert.deepEqual(sync,[uuid,uuid,secondUuid]);
 fail=true;
 await ui.change({refreshSignal:1});
 assert.ok(get("policy-stale-banner"));
 fail=false;
 await click("policy-stale-retry-btn");
 await click("policies-admin-btn-retry");
 assert.equal(ui.get("policy-workspaces-stale-banner"),undefined);
 assert.equal(ui.get("policy-stale-banner"),undefined);
});

test("remove only stale model IDs, clamp typed sizes on blur and keep a valid default",async t=>{
 const {ui,get,click,change,save,changes}=await policies(t,{enterpriseWorkspacePolicy:async()=>policy({
   allowed_model_ids:[first,"removed-1","removed-2",other]})});
 await click("m321-policy-clean-obsolete");
 assert.equal(ui.get("policy-missing-allowed-models"),undefined);
 for(const [text,expected] of [["",384],["255",256],["513",512],["320.6",321]]){
  await change("policy-storage-number-input",text);
  await ui.do(()=>get("policy-storage-number-input").onBlur());
  assert.equal(get("policy-storage-number-input").value,String(expected));
 }
 await save();
 assert.deepEqual(changes[0].allowed_model_ids,[first,other]);
});

test("M338-AIG-D003 | a partial sync cannot be summed as two successes when one request failed",async t=>{
 const reached=[];
 const {click,notices}=await policies(t,{listPersistentWorkspaces:async()=>[row(1,"RUNNING"),row(2,"PAUSED")],
  syncPersistentWorkspaceSkills:async id=>{
   reached.push(id);
   if(id===secondUuid)throw new TypeError("indisponible");
   return {workspace_id:id,status:"scheduled_for_running_workspace",synced_at:stamp};
  }});
 await click("m321-policy-sync-all-aifm");
 assert.deepEqual(reached,[uuid,secondUuid]);
 assert.ok(notices.some(a=>a[0]==="error"));
 assert.match(notices.at(-1)[1],/1 réussi.*1 échec/);
});

test("M338-AIG-D004 | a delayed read from before save cannot replace a confirmed policy",async t=>{
 const old=deferred();
 const {ui,get,api,change,save,changes}=await policies(t);
 api.enterpriseWorkspacePolicy=()=>old.promise;
 await ui.change({refreshSignal:1});
 await change("policy-storage-number-input","407");
 assert.notEqual(get("policy-save-btn").disabled,true);
 await save();
 assert.equal(changes[0].default_storage_mib,407);
 assert.equal(get("policy-storage-number-input").value,"407");
 await ui.do(()=>old.resolve(policy()));
 assert.equal(get("policy-storage-number-input").value,"407");
});
test("D • retirer un modèle indisponible distinct du défaut et demander une confirmation explicite pour conserver ce dernier",async t=>{
 const {ui,get,click,change,save,changes}=await policies(t,{enterpriseWorkspacePolicy:async()=>policy({
  default_model_id:"retired-default",allowed_model_ids:["retired-default","retired-other",first]})});
 await click("policy-remove-missing-model-retired-other");assert.ok(!ui.get("policy-missing-model-retired-other"));
 assert.ok(!ui.get("policy-remove-missing-model-retired-default"));await save();assert.deepEqual(changes,[]);
 await change("policy-confirm-missing-default",true);assert.equal(get("policy-confirm-missing-default").checked,true);
 await save();assert.equal(changes[0].default_model_id,"retired-default");assert.deepEqual(changes[0].allowed_model_ids,["retired-default",first]);
});
