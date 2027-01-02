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
const providerApi=(extra={})=>({enterpriseProviders:async()=>inventory(),enterpriseModels:async()=>models(),...extra});
const providers=(t,stubs={},path="/providers")=>mount(t,"views/ProvidersAdminView",{api:providerApi(stubs),refreshSignal:0},{path});
import {XAI_DEFAULT_MODEL as grok, XAI_DEFAULT_ENDPOINT as preset} from "../src/m321-suite-model.ts";
const add="providers-add-btn",template="m321-provider-tpl-xai",kind="providers-admin-select-provider-kind-select",
 destination="providers-admin-input-provider-endpoint-input",placement="providers-admin-select-provider-placement-select",
 badge="models-source-badge",mix="models-mixed-catalog-notice",query="m321-models-search",label="providers-admin-input-provider-name-input";
const choose=async(u,v)=>{await u.press(kind,"ArrowDown");await u.click(kind+"-option-"+v);};
const xai=()=>record(grok,{provider:"xAI",is_default:true}), builtin=()=>record(luna,{model_source:"builtin_sovereign",is_default:false});
const catalog=(t,source,rows,mixed=false)=>providers(t,{enterpriseModels:async()=>models(rows,{source,mixed_with_builtin:mixed,
 default_model_id:rows.find(x=>x.is_default)?.id??""})});
test("F • le nouveau préréglage remplit les champs visibles, conserve le brouillon en anglais et ne remplit pas les autres protocoles avec la même URL",async t=>{
 const u=await providers(t);const {get,click,lang}=u;
 await click(add);await click(template);assert.equal(get(label).value,"xAI (Grok)");assert.match(get(kind).textContent,/xAI/);
 assert.equal(get(destination).value,preset);assert.match(get(placement).textContent,/Cloud externe/i);
 await lang("en");assert.match(get(placement).textContent,/external cloud/i);assert.equal(get(destination).value,preset);
 await choose(u,"local_openai");assert.equal(get(destination).value,"");assert.match(get(placement).textContent,/internal inference/i);
 await u.close();const relay=await providers(t);await relay.click(add);await relay.click(template);
 await choose(relay,"aifm_c14_relay");assert.equal(relay.get(destination).value,"");assert.match(relay.get(placement).textContent,/C14/);
});
test("F • un chemin personnalisé saisi dans le préréglage n’est pas effacé au changement de protocole",async t=>{
 const u=await providers(t);const {get,click,type}=u;await click(add);await click(template);
 await type(destination,"https://atelier.invalid/v2");await choose(u,"openai_compatible");
 assert.equal(get(destination).value,"https://atelier.invalid/v2");
});
test("F • une provenance xAI seule se distingue du mélange C14 avec le catalogue intégré",async t=>{
 const a=await catalog(t,"xai_gateway_live",[xai()]);
 assert.match(a.get(badge).textContent,/direct.*xAI/i);assert.ok(!a.find(mix));await a.lang("en");
 assert.match(a.get(badge).textContent,/live.*xAI/i);await a.close();
 const b=await catalog(t,"c14_gateway_live",[record(haiku,{is_default:true}),builtin()],true);
 b.get(mix);assert.match(b.get(badge).textContent,/mixte.*C14/i);
 await b.lang("en");assert.match(b.get(badge).textContent,/mixed.*C14/i);
});
test("M338-AIG-F-AIG-027 • la provenance annoncée en tête du catalogue xAI doit signaler son mélange déclaré avec les entrées intégrées",async t=>{
 const {get,lang}=await catalog(t,"xai_gateway_live",[xai(),builtin()],true);
 assert.match(get(mix).textContent,/mixte/i);
 assert.notEqual(get("model-source-"+luna).textContent,get("model-source-"+grok).textContent);
 const fr=get(badge).textContent;await lang("en");assert.match(get(mix).textContent,/mixed/i);
 assert.deepEqual({fr:/mixte/i.test(fr),en:/mixed/i.test(get(badge).textContent)},{fr:true,en:true});
});
test("F • saisir une adresse après l’erreur d’un champ vide supprime la marque de validation",async t=>{
 const {get,find,click,type}=await providers(t);await click(add);await click("m321-provider-tpl-vllm");
 await click("provider-save-btn");get("provider-endpoint-error");assert.equal(get(destination).getAttribute("aria-invalid"),"true");
 await type(destination,preset);assert.ok(!find("provider-endpoint-error"));assert.notEqual(get(destination).getAttribute("aria-invalid"),"true");
});
test("M338-AIG-F-AIG-028 • choisir xAI après l’erreur d’adresse vide doit retirer cette erreur lorsque le champ se remplit",async t=>{
 const u=await providers(t);const {get,find,click}=u;await click(add);await click("m321-provider-tpl-vllm");
 await click("provider-save-btn");get("provider-endpoint-error");
 await choose(u,"xai");assert.equal(get(destination).value,preset);
 assert.deepEqual({message:!!find("provider-endpoint-error"),invalid:get(destination).getAttribute("aria-invalid")==="true"},
  {message:false,invalid:false});
});
test("F • les trois modèles du catalogue peuvent être retrouvés par deux critères successifs puis par un lien initial",async t=>{
 const {get,find,type}=await providers(t,{},"/providers?q=luna");
 assert.equal(get(query).value,"luna");get("model-card-"+luna);assert.ok(!find("model-card-"+haiku));
 await type(query,"HAIKU");get("model-card-"+haiku);await type(query," flash ");get("model-card-"+flash);
 await type(query,"");for(const id of [luna,haiku,flash])get("model-card-"+id);
});
test("M338-AIG-F-AIG-029 • un deuxième lien vers le catalogue sans démontage doit remplacer le critère du premier",async t=>{
 const {get,find,patch,back}=await mount(t,"views/ProvidersAdminView",{api:providerApi(),refreshSignal:0,inboundQuery:"luna"},{path:"/providers?q=luna"});
 get("model-card-"+luna);assert.equal(get(query).value,"luna");
 await back("/providers?q=haiku");await patch({inboundQuery:"haiku"});
 assert.equal(new URL(window.location.href).searchParams.get("q"),"haiku");
 assert.deepEqual({search:get(query).value,luna:!!find("model-card-"+luna),haiku:!!find("model-card-"+haiku)},
  {search:"haiku",luna:false,haiku:true});
});
