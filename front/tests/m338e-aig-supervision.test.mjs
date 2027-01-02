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
import {adminContext,adminOperations,workersPage,resourcesPage,brokersPage,workerId,brokerId,sessionId,fleetWorker,sessionResource,broker} from "./supervision-fixtures.mjs";
const drawer="supervision-inspection-drawer",search="supervision-search-input";
async function fleet(t,{path="/supervision",extra={},props={}}={}){
 const changes=[],reads=[];const ctx=adminContext(undefined,{operations:adminOperations({configuration_read:tenantScope})});
 const api={workers:async()=>{reads.push("agents");return workersPage([fleetWorker(1,{display_name:"Atelier Sud",state:"running"}),fleetWorker(2,{display_name:"Révision Nord"})]);},
 brokers:async()=>{reads.push("brokers");return brokersPage([broker({broker_id:brokerId(3),display_name:"Bureau Nord"})]);},
 resources:async()=>{reads.push("resources");return resourcesPage([sessionResource(4)]);},...extra};
 const a=await mount(t,"views/SupervisionView",{api,context:ctx,principal,refreshSignal:0,onSearchChange:x=>changes.push(x),...props},{path});
 const tab=async kind=>{const el=a.get("supervision-tab-"+kind);await flush(()=>el.dispatchEvent(new MouseEvent("mousedown",{button:0,bubbles:true,cancelable:true})));
  assert.equal(el.getAttribute("aria-selected"),"true");
  assert.equal(a.get("supervision-tabpanel-"+kind).hidden,false);};
 return {...a,tab,changes,reads};
}
test("E • activer les trois registres par leurs onglets, inspecter les références chargées et fermer le volet",async t=>{
 const {el,get,find,click,tab,reads}=await fleet(t);
 for(const [name,id,key] of [["workers","supervision-btn-inspect-item-"+workerId(2),workerId(2)],
   ["brokers","supervision-btn-inspect-item-2-"+brokerId(3),brokerId(3)],["resources","supervision-btn-inspect-item-3-0","session:"+sessionId(4)]]){
  await tab(name);await click(id);assert.equal(get(drawer).open,true);assert.equal(new URL(window.location.href).searchParams.get("di"),key);
  await click(drawer+"-close");assert.equal(get(drawer).open,false);assert.equal(new URL(window.location.href).searchParams.has("di"),false);
 }
 assert.deepEqual(reads,["agents","brokers","resources"]);
});
test("E • la dernière lecture disponible remplace les anciennes lignes dans les deux onglets et annonce le changement de statut",async t=>{
 let state="current",present=true;
 const {el,get,click,find,tab}=await fleet(t,{extra:{
  brokers:async()=>brokersPage([broker({broker_id:brokerId(3),display_name:"Plateforme",state})]),
  resources:async()=>resourcesPage(present?[sessionResource(4)]:[])
 }});
 await tab("brokers");const status="supervision-badge-item-4-"+brokerId(3),first=get(status).textContent;
 await tab("resources");get("supervision-btn-inspect-item-3-0");state="stale";present=false;await click("supervision-manual-refresh");
 get("supervision-empty-no-resources-title");assert.ok(!find("supervision-btn-inspect-item-3-0"));
 await tab("brokers");assert.notEqual(get(status).textContent,first);
});
test("E • recherche multi-terme avec accent décomposé, changement de langue, effacement et remontage sur le chemin courant",async t=>{
 const {get,find,type,lang,close,changes}=await fleet(t);
 await type(search,"nord Re\u0301vision");assert.equal(changes.at(-1),"nord Re\u0301vision");
 assert.ok(!find("supervision-btn-inspect-item-"+workerId(1)));get("supervision-btn-inspect-item-"+workerId(2));
 await lang("en");get("supervision-btn-inspect-item-"+workerId(2));
 const url=window.location.pathname+window.location.search;await close();
 const fresh=await fleet(t,{path:url});assert.equal(fresh.get(search).value,"");fresh.get("supervision-btn-inspect-item-"+workerId(1));
});
test("E • le retour vers une ligne chargée mène à la bonne catégorie et se limite à la dernière référence",async t=>{
 const {get,find,back,click}=await fleet(t);
 await back("/supervision?tab=brokers&dk=broker&di="+brokerId(3));assert.equal(get(drawer).open,true);
 assert.match(get(drawer).textContent,/Bureau Nord/);await click(drawer+"-close");
 await back("/supervision?tab=workers&dk=worker&di="+workerId(1));assert.equal(get(drawer).open,true);
 assert.match(get(drawer).textContent,/Atelier Sud/);assert.doesNotMatch(get(drawer).textContent,/Bureau Nord/);
 await back("/supervision");assert.equal(get(drawer).open,false);
});
