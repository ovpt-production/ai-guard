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
import {HumanApiError} from "../src/human-api.ts";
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
const size="policy-storage-number-input",save="policy-save-btn",meta="policy-timestamp-meta";
const name="providers-admin-input-provider-name-input",dialog="provider-editor-dialog",cancel="provider-cancel-btn";
test("E • aucun réglage local de remplacement avant la lecture, après refus de stockage ou pendant la reprise",async t=>{
 let n=0;const deferredRead=deferred();
 const {el,get,find,click}=await policies(t,{enterpriseWorkspacePolicy:async()=>{
  if(++n===1)throw new HumanApiError(501,"storage_capability_unavailable","SQLite required","contact_operator");
  if(n===2)return deferredRead.promise;
  throw new Error("interrompu");
 }});
 assert.match(get("policy-storage-unavailable-alert").textContent,/SQLite/i);
 assert.ok(!find(size)&&!find(save));await click("policy-retry-btn");assert.ok(!find(size)&&!find(save));
 await flush(()=>deferredRead.reject(new Error("lecture interrompue")));get("policy-load-error");assert.ok(!find("policy-form-card"));
 await click("policy-retry-btn");assert.equal(n,3);assert.ok(!find(size)&&!find(save));
});
test("E • le brouillon non publié devient une politique active de 300 Mio en conservant le délai non standard et la langue",async t=>{
 let stored=response({}, {is_default:true,updated_by:null});const writes=[];
 const {el,get,find,click,type,lang}=await policies(t,{enterpriseWorkspacePolicy:async()=>stored,
  updateEnterpriseWorkspacePolicy:async value=>{writes.push(value);stored=response(value);return stored;}});
 assert.match(get(meta).textContent,/jamais publiée/i);assert.doesNotMatch(get(meta).textContent,/dernière mise à jour/i);
 const initial=get("policy-idle-sleep-select").textContent;
 await type(size,"300");await lang("en");assert.equal(get(size).value,"300");
 assert.equal(find("policy-dirty-badge")!==null,true);await click(save);assert.equal(writes.length,1);
 assert.deepEqual([writes[0].default_storage_mib,writes[0].default_idle_sleep_secs],[300,2700]);
 await click("policies-refresh-btn");await lang("fr");assert.equal(get("policy-idle-sleep-select").textContent,initial);
 assert.equal(get(size).value,"300");assert.doesNotMatch(get(meta).textContent,/jamais publiée/i);
 assert.match(get(meta).textContent,/dernière mise à jour/i);
});
test("E • répertorier le défaut absent après panne puis catalogue vide et bloquer la soumission jusqu’à une décision explicite",async t=>{
 let n=0;const writes=[],missing="modele-non-publie";
 const {el,get,find,click,type}=await policies(t,{enterpriseWorkspacePolicy:async()=>response({default_model_id:missing}),
  enterpriseModels:async()=>{if(++n===1)throw new Error("catalogue interrompu");return models([]);},
  updateEnterpriseWorkspacePolicy:async body=>{writes.push(body);return response(body);}});
 get("policy-models-error");assert.match(get("policy-default-model-select").textContent,/modele-non-publie/);
 assert.ok(!el.textContent.includes(luna)&&!el.textContent.includes(haiku)&&!el.textContent.includes(flash));
 await click("policy-models-retry-btn");get("policy-models-empty-notice");get("policy-default-model-missing");
 await type(size,"300");await click(save);assert.deepEqual(writes,[]);get("policy-save-error");
 await click("policy-confirm-missing-default");await click(save);
 assert.equal(writes[0].default_model_id,missing);assert.equal(writes[0].default_storage_mib,300);
});
test("E • catalogue mixte, fenêtre non déclarée et troncature lisibles en français et anglais",async t=>{
 const fixture=models([record(luna,{status:"preview",capabilities:[],capabilities_declared:false,context_window_declared:false}),
  record(haiku,{status:"deprecated",model_source:"builtin_sovereign",allowed_by_policy:false})],
  {truncated:true,total_discovered:171,discovery_limit:128});
 const {get,lang}=await providers(t,{enterpriseModels:async()=>fixture});
 get("models-mixed-catalog-notice");assert.match(get("models-truncated-alert").textContent,/128/);
 assert.match(get("models-truncated-alert").textContent,/171/);assert.match(get("model-status-"+luna).textContent,/préversion/i);
 assert.match(get("model-status-"+haiku).textContent,/déprécié/i);
 assert.notEqual(get("model-policy-"+luna).textContent,get("model-policy-"+haiku).textContent);
 assert.notEqual(get("model-source-"+luna).textContent,get("model-source-"+haiku).textContent);
 const val=get("model-caps-undeclared-"+luna).textContent;
 await lang("en");assert.notEqual(get("model-caps-undeclared-"+luna).textContent,val);
 assert.match(get("model-context-"+luna).textContent,/undeclared|not declared/i);
 assert.match(get("model-status-"+haiku).textContent,/deprecated/i);
});
test("E • une actualisation récente prévaut sur deux lectures lentes et ne confond pas l’erreur des deux inventaires",async t=>{
 let n=0,m=0;const old=deferred(),wait=deferred();
 const {get,find,patch,click}=await providers(t,{enterpriseModels:async()=>{
  ++m;if(m===1)throw new Error("catalogue indisponible");if(m===3)return old.promise;return models([record(flash)]);
 },enterpriseProviders:async()=>{++n;if(n===2)return wait.promise;if(n===3)throw new Error("liste interrompue");return inventory();}});
 get("models-error-state");get("provider-edit-office");
 await click("models-error-retry-btn");get("model-card-"+flash);
 await patch({refreshSignal:1});await patch({refreshSignal:2});get("providers-stale-banner");
 await flush(()=>{old.resolve(models([record(haiku)]));wait.resolve(inventory());});
 assert.ok(!find("model-card-"+haiku));get("model-card-"+flash);get("providers-stale-banner");assert.ok(!find("models-stale-banner"));
 await click("providers-admin-btn-retry-2");assert.ok(!find("providers-stale-banner"));assert.deepEqual([n,m],[4,4]);
});
test("E • gérer le retour utilisateur d’un éditeur ouvert par lien direct sans déclencher d’enregistrement",async t=>{
 const writes=[];const {get,find,type,click,back}=await providers(t,{patchEnterpriseProvider:async(...a)=>writes.push(a)},"/providers?edit=office&lang=fr");
 assert.equal(get(dialog).open,true);assert.equal(get(name).value,provider.display_name);
 await type(name,"Brouillon");await back("/providers?lang=fr");
 assert.equal(get("provider-discard-confirm").open,true);await click("provider-discard-confirm-cancel");
 assert.equal(get(name).value,"Brouillon");assert.equal(new URL(window.location.href).searchParams.get("edit"),"office");
 await click(cancel);
 const returned=new Promise(resolve=>window.addEventListener("popstate",resolve,{once:true}));
 await act(async()=>{get("provider-discard-confirm-confirm").click();await returned;});
 assert.equal(get(dialog).open,false);assert.equal(new URL(window.location.href).searchParams.get("edit"),null);
 assert.equal(new URL(window.location.href).searchParams.get("lang"),"fr");assert.deepEqual(writes,[]);
});
test("E • contrôle natif à 129 puis 128 octets, focus d’erreur et relance du formulaire après une interruption",async t=>{
 const writes=[],calls=[];
 const {get,find,click,type}=await providers(t,{enterpriseProviders:async()=>{calls.push("read");return inventory();},
  createEnterpriseProvider:async r=>{writes.push(r);if(writes.length===1)throw new Error("interrompu");return {audit_event_id:uuid};}});
 await click("providers-add-btn");await click("m321-provider-tpl-vllm");
 await type("providers-admin-input-provider-id-input","Bureau-2");await type("providers-admin-input-provider-endpoint-input","https://bureau.invalid/v1");
 const tab="provider-save-btn",label="é".repeat(64);
 assert.equal(get(tab).form===get("providers-admin-form-provider-editor-form"),true);await type(name,label+"x");
 await click(tab);assert.equal(document.activeElement===get(name),true);assert.equal(get(name).getAttribute("aria-invalid"),"true");
 assert.match(get("provider-name-error").textContent,/12[89]/);assert.equal(writes.length,0);
 await type(name,label);assert.ok(!find("provider-name-error"));await click(tab);
 get("provider-form-error");assert.equal(get(name).value,label);assert.equal(writes.length,1);
 assert.deepEqual(writes[0],{display_name:label,id:"bureau-2",endpoint:"https://bureau.invalid/v1",enabled:true,
  provider_kind:"local_openai",placement_class:"internal_inference",source:"openbao"});
 await click(tab);assert.deepEqual(writes,[writes[0],writes[0]]);assert.equal(calls.length,2);assert.equal(get(dialog).open,false);
});
test("M338-AIG-E-AIG-001 • les sous-titres de carte des politiques ne doivent pas enfermer la date dépliable dans un paragraphe",async t=>{
 const {el,get}=await policies(t);
 assert.ok(el.querySelector("section details > summary"));
 const dates=[...el.querySelectorAll("section p details > summary")];
 assert.deepEqual(dates.map(n=>n.getAttribute("data-testid")),[]);
});
