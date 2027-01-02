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
const record={id:"office",display_name:"Office",provider_kind:"aifm_c14_relay",endpoint:"https://office.invalid",
 placement_class:"sovereign_c14",enabled:true,source:"managed_relay",health:"healthy",updated_at:stamp};
const providerPage=(items=[record])=>({version:1,can_manage:true,tenant_id:"office",evaluated_at:stamp,items});
const toggle=id=>"m321-model-toggle-"+id;
const fallback=id=>"m321-model-default-"+id;
const third="gemini-3.5-flash-lite";
const editor="provider-editor-dialog",discard="provider-discard-confirm";
const input=name=>"providers-admin-input-provider-"+name+"-input";
const list=name=>"providers-admin-select-provider-"+name+"-select";
async function open(t,stubs={},path="/providers",locale="fr"){
 const resolved=[],events=observe(t);
 window.location=new URL(path,"https://example.invalid/");
 const api={enterpriseProviders:async()=>providerPage(),enterpriseModels:async()=>cataloguePage(),...stubs};
 const ui=await renderView("ProvidersAdminView",{context:admin(),api,refreshSignal:0,onSuiteResolved:(...args)=>resolved.push(args)},locale);
 const a=actions(t,ui);
 const submit=()=>ui.do(()=>{
  const button=a.get("provider-save-btn"),form=a.get("providers-admin-form-provider-editor-form");
  assert.equal(button.form,form.id);assert.equal(button.type,"submit");assert.equal(button.disabled,false);
  let prevented=false;
  form.onSubmit({preventDefault(){prevented=true;}});
  assert.equal(prevented,true);
 });
 return {...a,submit,resolved,events};
}
test("D • un échec isolé sur chaque carte, reprise à froid, puis conservation du dernier succès avant une nouvelle lecture",async t=>{
 let p=0,m=0;
 const read=(n,data)=>{if(n===1 || n===3)throw new Error("interrupted");return data;};
 const {ui,click,get}=await open(t,{enterpriseProviders:async()=>read(++p,providerPage()),enterpriseModels:async()=>read(++m,cataloguePage())});
 get("models-error-retry-btn");get("providers-error-retry-btn");
 await click("providers-error-retry-btn");get("provider-edit-office");
 assert.deepEqual([p,m],[2,1]);
 await click("models-error-retry-btn");get(toggle(other));
 await click("providers-refresh-btn");
 assert.deepEqual([p,m],[3,3]);get("providers-admin-btn-retry");get("providers-admin-btn-retry-2");
 get("provider-edit-office");get(toggle(other));
 await click("providers-admin-btn-retry");assert.ok(!ui.get("providers-admin-btn-retry"));
 await click("providers-admin-btn-retry-2");assert.ok(!ui.get("providers-admin-btn-retry-2"));
 await click("providers-retry-btn");assert.deepEqual([p,m],[5,4]);
 await click("models-retry-btn");assert.deepEqual([p,m],[5,5]);
});
test("D • rechercher puis changer le modèle par défaut et vérifier les transitions échec, retrait et réactivation",async t=>{
 const writes=[];
 const {ui,get,click,change,events,resolved}=await open(t,{togglePolicyModel:async body=>{
  writes.push(body);if(writes.length===2)throw new Error("interrupted");
  return policy({default_model_id:other,allowed_model_ids:writes.length===3?[other]:["*"]});
 }});
 await change("m321-models-search","  HAIKU ");
 get(toggle(other));assert.ok(!ui.get(toggle(first)));
 await change("m321-models-search","absent");assert.ok(!ui.get(toggle(other)));
 await change("m321-models-search","catalogue");get(toggle(first));
 await click(fallback(other));assert.ok(!ui.get(fallback(other)));get(fallback(first));
 assert.equal(get(toggle(other)).disabled,true);
 const act=value=>ui.do(()=>get(toggle(first)).onCheckedChange(value));
 await act(false);assert.equal(get(toggle(first)).checked,true);
 await act(false);assert.equal(get(toggle(first)).checked,false);
 await act(true);assert.equal(get(toggle(first)).checked,true);
 assert.deepEqual(writes.map(r=>[r.model_id,r.provider_id,r.allowed,r.set_as_default]),
  [[other,"catalogue",true,true],[first,"catalogue",false,false],[first,"catalogue",false,false],[first,"catalogue",true,false]]);
 assert.deepEqual(events.map(x=>x[0]),["success","error","success","success"]);
 assert.deepEqual(resolved,[["model_policy_updated",other],["model_policy_updated",first],["model_policy_updated",first]]);
});
test("D • création depuis un préréglage, correction des champs, conservation du brouillon puis succès et relecture",async t=>{
 const writes=[];let reads=0;
 const {ui,get,click,change,select,submit,resolved}=await open(t,{enterpriseProviders:async()=>{reads++;return providerPage();},
  createEnterpriseProvider:async body=>{writes.push(body);if(writes.length===1)throw new Error("503");return {audit_event_id:marker(7)};}});
 await click("providers-add-btn");assert.equal(get(editor).open,true);
 await submit();get("provider-validation-summary");assert.equal(writes.length,0);
 await click("m321-provider-tpl-vllm");assert.ok(!ui.get("provider-validation-summary"));assert.ok(get(input("name")).value);
 await change(input("name")," Atelier local ");await change(input("id"),"Equipe-2");
 await change(input("endpoint"),"https://team.invalid/v1");
 await select(list("kind"),"aifm_c14_relay");await select(list("placement"),"sovereign_c14");await select(list("source"),"managed_relay");
 await ui.do(()=>get("providers-admin-switch-enable-provider").onCheckedChange(false));
 await submit();get("provider-form-error");assert.equal(get(editor).open,true);assert.equal(get(input("name")).value," Atelier local ");
 assert.deepEqual(writes,[{id:"equipe-2",display_name:"Atelier local",endpoint:"https://team.invalid/v1",enabled:false,
  placement_class:"sovereign_c14",source:"managed_relay",provider_kind:"aifm_c14_relay"}]);
 await submit();assert.deepEqual(writes,[writes[0],writes[0]]);assert.equal(get(editor).open,false);assert.equal(reads,2);
 assert.deepEqual(resolved,[["provider_updated","equipe-2"]]);
});
test("D • édition par lien, retour puis restauration du brouillon et changement de fournisseur après abandon consenti",async t=>{
 const listeners=new Set();
 t.mock.method(window,"addEventListener",(kind,fn)=>{if(kind==="popstate")listeners.add(fn);});
 t.mock.method(window,"removeEventListener",(kind,fn)=>{if(kind==="popstate")listeners.delete(fn);});
 const {ui,get,click,change}=await open(t,{},"/providers?edit=office","en");
 const back=path=>ui.do(()=>{visit(null,"",path);for(const listener of listeners)listener();});
 assert.equal(get(editor).open,true);assert.equal(get(input("name")).value,"Office");
 await change(input("name"),"Draft");
 await back("/providers?create=1");assert.equal(get(discard).open,true);
 await back("/providers?edit=office");assert.equal(get(discard).open,false);assert.equal(get(input("name")).value,"Draft");
 await back("/providers");await ui.do(()=>get(discard).onClose());
 assert.equal(get(input("name")).value,"Draft");assert.equal(window.location.search,"?edit=office");
 await back("/providers?create=1");await ui.do(()=>get(discard).onConfirm());
 assert.equal(get(editor).open,true);assert.equal(get(input("name")).value,"");
 await ui.do(()=>get(editor).onClose());assert.equal(get(editor).open,false);
 await back("/providers?edit=missing");get("providers-admin-btn-close");
 await click("providers-admin-btn-close");assert.ok(!ui.get("providers-admin-btn-close"));
 await click("provider-edit-office");await change(input("name"),"new");
 await click("provider-cancel-btn");assert.equal(get(discard).open,true);
 await ui.do(()=>get(discard).onConfirm());assert.equal(get(editor).open,false);
});
test("D • annuler la désactivation fictive et vérifier la reprise après une édition en échec dans le serveur simulé",async t=>{
 const writes=[];const pending=deferred();
 const {ui,get,click,change,submit,resolved}=await open(t,{patchEnterpriseProvider:async (id,body)=>{
  writes.push([id,body.display_name]);return pending.promise;
 }});
 await ui.do(()=>get("providers-admin-switch-organization-wide-item-office").onCheckedChange(false));
 assert.equal(get("provider-disable-confirm").open,true);assert.match(get("provider-disable-confirm").body,/Office/);
 await ui.do(()=>get("provider-disable-confirm").onClose());assert.deepEqual(writes,[]);
 await click("provider-edit-office");await change(input("name"),"Office 2");await submit();
 assert.equal(get(editor).busy,true);assert.equal(get("provider-save-btn").disabled,true);
 await ui.do(()=>get(editor).onClose());assert.equal(get(editor).open,true);
 await ui.do(()=>pending.reject(new Error("édition interrompue")));get("provider-form-error");
 assert.equal(get(editor).busy,false);assert.equal(get(input("name")).value,"Office 2");
 assert.deepEqual(writes,[["office","Office 2"]]);assert.deepEqual(resolved,[]);
});
test("M338-AIG-D005 • la deuxième bascule doit être indisponible ou appliquer le geste pendant la première demande",async t=>{
 const pending=deferred(),writes=[];
 const {ui,get}=await open(t,{enterpriseModels:async()=>cataloguePage([model(first),model(other),{...model(third),display_name:"Flash Lite"}]),
  togglePolicyModel:async body=>{writes.push(body.model_id);return pending.promise;}});
 await ui.do(()=>get(toggle(other)).onCheckedChange(false));
 assert.equal(get(toggle(other)).disabled,true);assert.equal(get(fallback(third)).disabled,true);
 const available=!get(toggle(third)).disabled;
 if(available)await ui.do(()=>get(toggle(third)).onCheckedChange(false));
 await ui.do(()=>pending.resolve(policy({allowed_model_ids:[first,third]})));
 assert.equal(get(toggle(other)).checked,false);
 assert.deepEqual(writes,available?[other,third]:[other]);
});
test("M338-AIG-D006 • une réponse de catalogue plus ancienne ne doit pas annuler le modèle par défaut confirmé",async t=>{
 const pending=deferred();let count=0;
 const {ui,get,click,resolved}=await open(t,{enterpriseModels:async()=>++count===1?cataloguePage():pending.promise,
  togglePolicyModel:async()=>policy({default_model_id:other})});
 await click("models-retry-btn");assert.equal(count,2);
 await click(fallback(other));assert.equal(get(toggle(other)).disabled,true);
 assert.deepEqual(resolved,[["model_policy_updated",other]]);
 await ui.do(()=>pending.resolve(cataloguePage()));
 assert.equal(get(toggle(other)).disabled,true);
});
