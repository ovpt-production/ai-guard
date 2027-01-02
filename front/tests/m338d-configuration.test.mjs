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
import {configurationBody} from "./admin-fixtures.mjs";
const entries=[{axis:"build",key:"version",value:"1.2.3",provenance:"declared"},
 {axis:"storage",key:"backend",value:"sqlite",provenance:"configured"},
 {axis:"runtime",key:"kubernetes_held_create",value:"false",provenance:"default"},
 {axis:"identity",key:"oidc_close_debt_count",value:"0",provenance:"derived"}];
const cfg=(items=entries)=>configurationBody("office",{entries:items});
const axis=name=>"configuration-btn-button-item-"+name;
const all="configuration-btn-button",diag=all+"-2";
const caps={features:{kubernetes_enabled:false,enterprise_governance_enabled:true}};
async function config(t,{path="/configuration",read=async()=>cfg(),options={}}={}){
 window.location=new URL(path,"https://example.invalid/");
 const events=new EventTarget();
 t.mock.method(window,"addEventListener",events.addEventListener.bind(events));t.mock.method(window,"removeEventListener",events.removeEventListener.bind(events));
 window.dispatchEvent=events.dispatchEvent.bind(events);globalThis.PopStateEvent=Event;
 const api={configuration:read};
 const ui=await renderView("ConfigurationView",{context:admin(),api,refreshSignal:0,capabilities:caps,...options},"fr");
 const back=path=>ui.do(()=>{visit(null,"",path);events.dispatchEvent(new Event("popstate"));});
 return {...actions(t,ui),back};
}
test("D • catégorie en lien direct, repli sur la liste, choix isolé et retour avec critères dans les deux langues",async t=>{
 const {ui,get,click,back}=await config(t,{path:"/configuration?axis=storage&diag=1"});
 assert.equal(get(axis("storage"))["aria-pressed"],true);assert.equal(get(diag)["aria-expanded"],true);
 get("config-provenance-storage-backend");assert.ok(!ui.get("config-provenance-build-version"));
 await click(all);get("config-provenance-build-version");assert.equal(window.location.search,"?diag=1");
 await click(diag);assert.equal(get(diag)["aria-expanded"],false);
 await click(axis("build"));assert.equal(window.location.search,"?axis=build");
 await ui.locale("en");assert.equal(get(axis("build"))["aria-pressed"],true);
 await back("/configuration?axis=storage&diag=1");assert.equal(get(diag)["aria-expanded"],true);
 assert.equal(get(axis("storage"))["aria-pressed"],true);assert.ok(!ui.get(axis("runtime")));
 await back("/configuration?axis=removed");assert.equal(get(all)["aria-pressed"],true);assert.equal(window.location.search,"");
});
test("D • les liens fournisseur et politique distinguent le clic simple du raccourci de nouvel onglet",async t=>{
 const {ui,get,back}=await config(t);
 for(const key of ["providers","policies"]){
  const btn=get("config-link-"+key);
  assert.equal(btn.href,"/"+key);
  for(const mod of ["metaKey","ctrlKey","shiftKey","altKey"]){
   let intercepted=false;
   await ui.do(()=>get("config-link-"+key).onClick({[mod]:true,preventDefault(){intercepted=true;}}));
   assert.equal(intercepted,false);assert.equal(window.location.pathname,"/configuration");
  }
  let intercepted=false;
  await ui.do(()=>get("config-link-"+key).onClick({preventDefault(){intercepted=true;}}));
  assert.equal(intercepted,true);assert.equal(window.location.pathname,"/"+key);
  await back("/configuration");
 }
});
test("D • reprise après absence du service, remplacement de la réponse antérieure et mode sans catalogue",async t=>{
 let n=0,signal;const pending=deferred();
 const {ui,get,click}=await config(t,{read:async s=>{
  ++n;if(n===1)throw new Error("configuration indisponible");
  if(n===2){signal=s;return pending.promise;}
  return cfg([{...entries[1],value:"mysql"}]);}});
 get("configuration-alert-retry");await click("configuration-btn-retry");get("configuration-loading");
 await ui.change({refreshSignal:1});assert.equal(signal.aborted,true);get("config-enterprise-storage-unavailable");
 await ui.do(()=>pending.resolve(cfg()));assert.ok(!ui.get("config-link-policies"));get("config-enterprise-storage-unavailable");
 await ui.change({api:{configuration:async()=>cfg([])},capabilities:null});
 get("config-entries-empty");get("config-capabilities-unknown-note");assert.equal(get(all)["aria-pressed"],true);
 assert.ok(!ui.get("configuration-btn-show-all-categories"));
});
