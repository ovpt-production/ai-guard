import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {readFileSync} from "node:fs";
import {compileFunction} from "node:vm";
import {basename} from "node:path";
import ts from "typescript";
import React,{act} from "react";
import {context,principal,catalogue,organization,tenantScope,uuid,secondUuid} from "./human-fixtures.mjs";

// jsdom is a test-only dependency. No page, service or application data is fetched.
const local=createRequire(import.meta.url);
const {JSDOM}=local("jsdom");
const dom=new JSDOM("<!doctype html><html><body></body></html>",{url:"https://example.invalid/",pretendToBeVisual:true});
const {window}=dom,{document}=window;
for(const name of ["window","document","navigator","Node","NodeFilter","Element","HTMLElement","HTMLInputElement","HTMLSelectElement","HTMLTextAreaElement","HTMLFormElement","HTMLButtonElement","HTMLDialogElement","DocumentFragment","MutationObserver","CustomEvent","Event","EventTarget","PointerEvent","KeyboardEvent","MouseEvent","PopStateEvent","getComputedStyle","requestAnimationFrame","cancelAnimationFrame"]){
 Object.defineProperty(globalThis,name,{value:window[name],configurable:true,writable:true});
}
globalThis.IS_REACT_ACT_ENVIRONMENT=true;
globalThis.fetch=async()=>{throw new Error("local fixtures only");};
window.fetch=globalThis.fetch;
HTMLElement.prototype.scrollIntoView=()=>{};
HTMLElement.prototype.hasPointerCapture=()=>false;
HTMLElement.prototype.setPointerCapture=()=>{};
HTMLElement.prototype.releasePointerCapture=()=>{};
if(!HTMLDialogElement.prototype.showModal){
 HTMLDialogElement.prototype.showModal=function(){this.open=true;};
 HTMLDialogElement.prototype.close=function(){this.open=false;this.dispatchEvent(new Event("close"));};
}
globalThis.ResizeObserver=window.ResizeObserver=class{observe(){}unobserve(){}disconnect(){}};
window.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});
const {createRoot}=await import("react-dom/client");
test.after(()=>window.close());
const components=new Map(),toast={success(){},error(){},info(){},warning(){},clear(){}};
function load(path){
 const url=path instanceof URL?path:new URL("../src/"+path+".tsx",import.meta.url);
 if(components.has(url.href))return components.get(url.href);
 const result={};components.set(url.href,result);
 const require=createRequire(url);
 const code=ts.transpileModule(readFileSync(url,"utf8"),{
 compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX},
 }).outputText;
 const evaluate=compileFunction(code,["exports","require"],{filename:fileURLToPath(url)});
 evaluate(result,id=>{
  if(id.endsWith("Toast.tsx"))return {useToast:()=>toast};
  if(id==="recharts")return new Proxy({},{get:()=>()=>null});
  if(id.endsWith(".tsx"))return load(new URL(id,url));
  if(id.endsWith(".css"))return {};
  return require(id);
 });
 return result;
}
const pause=()=>new Promise(resolve=>setImmediate(resolve));
async function flush(fn){await act(async()=>{fn?.();await pause();await pause();});}
const deferred=()=>Promise.withResolvers();
const marker=i=>"00000000-0000-4000-8000-"+String(i).padStart(12,"0");
const stamp="2027-01-01T10:00:00Z";
const admin=()=>({...context("office","administration"),operations:catalogue({resources_read:organization,
 workers_read:tenantScope,brokers_read:tenantScope,summary_read:tenantScope,quota_read:tenantScope,
 usage_read:tenantScope,memberships_read:organization,events_read_metadata:organization})});
async function mount(t,path,props={},options={}){
 window.history.replaceState(null,"",options.path??"/");
 const subject=load(path)[options.name??basename(path)];
 assert.ok(subject,path);
 const {I18nProvider,useI18n}=load("i18n/index");
 const el=document.createElement(options.dialog?"dialog":"main");document.body.appendChild(el);if(options.dialog)el.open=true;
 const root=createRoot(el);let labels;
 function Page(){labels=useI18n();return React.createElement(subject,props);}
 const render=()=>root.render(React.createElement(I18nProvider,{initialLocale:options.locale??"fr"},React.createElement(Page)));
 let closed=false;
 const close=async()=>{if(closed)return;closed=true;await flush(()=>root.unmount());el.remove();};
 t.after(close);await flush(render);
 const find=id=>document.querySelector('[data-testid="'+id+'"]');
 const get=id=>{const target=find(id);assert.ok(target,"commande "+id);return target;};
 const click=id=>flush(()=>{const target=get(id);assert.equal(Boolean(target.disabled),false,id);target.click();});
 const type=(id,text)=>flush(()=>{
  const target=get(id);assert.ok(!target.disabled);
  const kind=target instanceof HTMLSelectElement?HTMLSelectElement:target instanceof HTMLTextAreaElement?HTMLTextAreaElement:HTMLInputElement;
  Object.getOwnPropertyDescriptor(kind.prototype,"value").set.call(target,text);
  target.dispatchEvent(new Event(kind===HTMLSelectElement?"change":"input",{bubbles:true}));
 });
 const press=(id,key,props={})=>flush(()=>get(id).dispatchEvent(new KeyboardEvent("keydown",{key,bubbles:true,cancelable:true,...props})));
 const patch=data=>flush(()=>{Object.assign(props,data);render();});
 const lang=code=>flush(()=>labels.setLocale(code));
 const back=url=>flush(()=>{window.history.replaceState(null,"",url);window.dispatchEvent(new PopStateEvent("popstate"));});
 const tick=()=>flush();
 return {el,get,find,click,type,press,patch,lang,back,tick,close};
}
const luna="gpt-6-luna",haiku="claude-haiku-5-5",flash="gemini-3.5-flash-lite";
const record=(id,patch={})=>({id,display_name:id,provider:"Catalogue",status:"active",model_source:"live_discovered",
 allowed_by_policy:true,is_default:id===luna,capabilities:["text"],capabilities_declared:true,
 context_window:8192,context_window_declared:true,...patch});
const models=(rows=[record(luna),record(haiku),record(flash)],extra={})=>({version:1,source:"c14_gateway_live",default_model_id:luna,
 policy_allowed_model_ids:["*"],fetched_at:stamp,models:rows,...extra});
const provider={id:"office",display_name:"Bureau Nord",provider_kind:"aifm_c14_relay",source:"managed_relay",
 endpoint:"https://office.invalid",health:"healthy",enabled:true,placement_class:"sovereign_c14",updated_at:stamp};
const inventory=()=>({version:1,tenant_id:"office",evaluated_at:stamp,can_manage:true,items:[provider]});
const response=(choice={},extra={})=>({version:1,tenant_id:"office",can_manage:true,can_sync_skills:false,is_default:false,
 updated_at:stamp,updated_by:"Bureau",policy:{instance_lifecycle_mode:"persistent",default_storage_mib:384,
 default_idle_sleep_secs:2700,allowed_model_ids:["*"],default_model_id:luna,aifm_skills_auto_sync:false,...choice},...extra});
const policyApi=(extra={})=>({context:admin(),enterpriseWorkspacePolicy:async()=>response(),enterpriseModels:async()=>models(),
 listPersistentWorkspaces:async()=>[],...extra});
const providerApi=(extra={})=>({enterpriseProviders:async()=>inventory(),enterpriseModels:async()=>models(),...extra});
const policies=(t,stubs={})=>mount(t,"views/PoliciesAdminView",{api:policyApi(stubs),refreshSignal:0},{path:"/policies"});
const providers=(t,stubs={},path="/providers")=>mount(t,"views/ProvidersAdminView",{api:providerApi(stubs),refreshSignal:0},{path});
const now=Math.floor(Date.now()/1000);
const core=(n,state="RUNNING",generation=1)=>parsePersistentWorkspaceRecord({
 schema_version:"aifm.persistent-workspace.v1",workspace_id:marker(n),installation_id:uuid,tenant_id:secondUuid,
 owner_principal_id:"fixture",owner_display_name:"Office",label:"Atelier "+n,state,generation,runtime_kind:"kubernetes",
 image_digest:"fixture",image_ref:"fixture",volume_name:"Volume "+n,workload_name:"Dossier "+n,
 ui_base_path:"/ui-proxy/workspaces/"+marker(n),resources:{cpu_millicores:750,memory_mib:1024,storage_gib:3,pids_limit:16},
 idle_sleep_secs:600,ttl_secs:86400,storage_bytes_used:0,created_at:now-7200,updated_at:now-500,last_active_at:now-400,expires_at:now+3600});
const row=(n,extra={})=>({...core(n),ui_origin:"https://workspace.invalid",data_workspace_id:marker(n+50),data_workspace_slug:"equipe-"+n,...extra});
const person=()=>({...context(),capabilities:["read_metadata","stop_session"]});
const office=()=>({...admin(),capabilities:["read_metadata","stop_session","manage_memberships"],
 operations:catalogue({resources_read:organization,memberships_manage:["granted","organization","available"]})});
const fleet=(t,load,more={},ctx=person(),extra={})=>mount(t,"views/WorkspacesView",{context:ctx,api:{listPersistentWorkspaces:load,...more},principal,
 routeQuery:{},refreshSignal:0,capabilities:null,onOpenWorkspaceLaunch(){},onOpenWorkspaceDetail(){},onBackToWorkspaces(){},...extra},{path:"/workspaces"});
import {parsePersistentWorkspaceRecord} from "../src/persistent-workspaces-model.ts";

const paused=()=>core(1,"PAUSED",2);
const modelsAfter=()=>models([record(luna,{is_default:false}),record(haiku,{is_default:true})],{default_model_id:haiku});
const signalLedger=(before,after,overlap)=>{
 const wait=deferred(),calls=[];
 return {wait,calls,read:async signal=>{
  calls.push(signal);if(overlap&&calls.length===2)return wait.promise;
  return calls.length===1?before():after();
 }};
};
async function workspace(t,overlap){
 const ledger=signalLedger(()=>[core(1)],()=>[paused()],overlap);
 const {get,find,click,patch}=await fleet(t,ledger.read,{pausePersistentWorkspace:async()=>paused()});
 if(overlap)await patch({refreshSignal:1});
 await click("workspace-pause-btn");await click("ws-pause-dialog-confirm");
 assert.ok(!find("workspace-pause-btn"));
 if(overlap){
  assert.equal(ledger.calls[1].aborted,true);
  await flush(()=>ledger.wait.resolve([core(1)]));assert.ok(!find("workspace-pause-btn"));
 }
 const btn="workspaces-btn-refresh",busy=get(btn).getAttribute("aria-busy"),before=ledger.calls.length;
 await click(btn);
 assert.deepEqual({busy,reads:ledger.calls.length-before},{busy:null,reads:1});
}
async function policy(t,overlap){
 const previous=()=>response(),current=()=>response({default_storage_mib:407});
 const ledger=signalLedger(previous,current,overlap),writes=[];
 const {get,click,type,patch}=await policies(t,{enterpriseWorkspacePolicy:ledger.read,
  updateEnterpriseWorkspacePolicy:async req=>{writes.push(req.default_storage_mib);return current();}});
 if(overlap)await patch({refreshSignal:1});
 await type("policy-storage-number-input","407");await click("policy-save-btn");
 assert.deepEqual(writes,[407]);assert.equal(get("policy-storage-number-input").value,"407");
 if(overlap){
  assert.equal(ledger.calls[1].aborted,true);await flush(()=>ledger.wait.resolve(previous()));
  assert.equal(get("policy-storage-number-input").value,"407");
 }
 const btn="policies-refresh-btn",busy=get(btn).getAttribute("aria-busy"),before=ledger.calls.length;
 await click(btn);assert.deepEqual({busy,reads:ledger.calls.length-before},{busy:null,reads:1});
}
async function readModelsAfterChoice(t,overlap){
 const ledger=signalLedger(()=>models(),modelsAfter,overlap),writes=[];
 const {get,find,click,patch}=await providers(t,{enterpriseModels:ledger.read,togglePolicyModel:async req=>{
  writes.push(req.model_id);return response({default_model_id:haiku});
 }});
 if(overlap)await click("models-retry-btn");
 const choose="m321-model-default-"+haiku;await click(choose);
 assert.deepEqual(writes,[haiku]);assert.ok(!find(choose));
 if(overlap){
  assert.equal(ledger.calls[1].aborted,true);await flush(()=>ledger.wait.resolve(models()));assert.ok(!find(choose));
 }
 const btn="models-retry-btn",busy=get(btn).getAttribute("aria-busy"),before=ledger.calls.length;
 await click(btn);assert.deepEqual({busy,reads:ledger.calls.length-before},{busy:null,reads:1});
}
test("F • après une mise en veille sans lecture concurrente, Actualiser relit la liste",t=>workspace(t,false));
test("M338-AIG-F-AIG-001 • la veille confirmée conserve sa valeur mais doit aussi libérer Actualiser après interruption d’une lecture",t=>workspace(t,true));
test("F • après une écriture isolée de 407 Mio, la commande de relecture reste disponible",t=>policy(t,false));
test("M338-AIG-F-AIG-002 • relire la politique après abandon d’une lecture antérieure à l’écriture",t=>policy(t,true));
test("F • un modèle choisi sans lecture concurrente autorise la relecture immédiate du catalogue",t=>readModelsAfterChoice(t,false));
test("M338-AIG-F-AIG-003 • le catalogue reste actualisable après remplacement d’une lecture par un changement de modèle",t=>readModelsAfterChoice(t,true));
