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
import {configurationBody} from "./admin-fixtures.mjs";
import {SUPPORTED_LOCALE_CODES} from "../src/i18n/locales/index.ts";
test("E • l’accueil en attente ne transmet aucun clic, la commande de reprise du composant visuel ne s’active qu’après le chargement",async t=>{
 const seen=[];
 const {el,get,find,click,patch}=await mount(t,"components/ovpt-v2/AuthGate",{state:"loading",locale:"fr",ctaTestId:"continue",
  ctaLabel:"Reprendre",onLogin:()=>seen.push("rappel local")});
 assert.ok(!find("continue"));get("ovpt-auth-gate-loading");
 await patch({state:"error",errorMessage:"Lecture interrompue",ctaDisabled:true});
 assert.equal(get("ovpt-auth-gate-notice").getAttribute("role"),"alert");await flush(()=>get("continue").click());assert.deepEqual(seen,[]);
 await patch({ctaDisabled:false,errorMessage:undefined});assert.ok(!find("ovpt-auth-gate-notice"));await click("continue");
 assert.deepEqual(seen,["rappel local"]);
});
test("E • la liste des langues réellement publiée bascule depuis le menu mobile entre deux libellés",async t=>{
 assert.deepEqual([...SUPPORTED_LOCALE_CODES].sort(),["en","fr"]);const active=[];
 const {get,press,click}=await mount(t,"components/LanguageSelector",{"data-testid":"langs",variant:"mobile",onLocaleSelect:x=>active.push(x)});
 for(const code of ["en","fr"]){
  await press("langs","ArrowDown");await click("langs-option-"+code);assert.equal(get("langs").dataset.activeLocale,code);
  assert.ok(document.documentElement.lang.startsWith(code));assert.equal(active.at(-1),code);
 }
});
test("E • la dernière catégorie disparue dans une nouvelle configuration revient automatiquement à Toutes",async t=>{
 let n=0;
 const {el,get,find,patch,click}=await mount(t,"views/ConfigurationView",{context:admin(),capabilities:null,refreshSignal:0,api:{
  configuration:async()=>configurationBody("office",{entries:++n===1?[{axis:"build",key:"version",value:"1",provenance:"declared"}]:[]})}},{path:"/configuration"});
 await click("configuration-btn-button-item-build");assert.equal(new URL(window.location.href).searchParams.get("axis"),"build");
 await patch({refreshSignal:1});get("config-entries-empty");assert.equal(get("configuration-btn-button").getAttribute("aria-pressed"),"true");
 assert.ok(!find("configuration-btn-show-all-categories"));assert.equal(new URL(window.location.href).searchParams.has("axis"),false);
});
test("E • pour une date de moins d’une minute, afficher le détail absolu puis retrouver la nouvelle date et la nouvelle langue",async t=>{
 const fixed=Date.parse(stamp);t.mock.method(Date,"now",()=>fixed);
 const {get,find,click,lang,patch}=await mount(t,"ui/RelativeTime",{iso:new Date(fixed-30_000).toISOString()});
 const id="relative-time-disclosure";const exact=get(id).title;assert.notEqual(get(id).textContent,exact);
 await click(id);await act(async()=>await new Promise(r=>setTimeout(r,5)));assert.equal(get(id).textContent,exact);
 await patch({iso:new Date(fixed-90_000).toISOString()});assert.notEqual(get(id).title,exact);assert.equal(get(id).textContent,get(id).title);
 await lang("en");assert.equal(get(id).textContent,get(id).title);
 await patch({iso:null});assert.ok(!find(id));
});
test("E • réduire puis relire un intervalle sans symbole de latence quand les événements ne sont pas mesurés",async t=>{
 const point=(allow,review,deny)=>({label:"A",rangeLabel:"UTC",allow,review,deny});
 const {get,click,patch}=await mount(t,"components/charts/ActivityLatencyChart",{showLatency:true,points:[point(0,0,0),point(1,0,1)]});
 await click("activity-buckets-toggle");const rows=()=>[...get("activity-buckets-table").querySelectorAll("tbody tr")];
 assert.equal(rows()[0].lastElementChild.textContent,"—");assert.notEqual(rows()[1].lastElementChild.textContent,"—");
 await patch({showLatency:false,points:[{...point(1,2,3),unspecified:4},{...point(0,0,0),indeterminate:true}]});
 assert.deepEqual([...rows()[0].cells].map(x=>x.textContent),["UTC","1","2","3","4"]);
 assert.equal(rows()[1].cells[1].colSpan,4);assert.equal(get("activity-buckets-toggle").getAttribute("aria-expanded"),"true");
});
test("M338-AIG-E-AIG-013 • un ancien chargement ne doit pas revenir après le remplacement du lecteur d’activités personnelles",async t=>{
 const old=deferred();const fixture=n=>({blocks:[],requests:[],summary:{blocked_count:n,pending_requests_count:0,resolved_count:0}});
 const {el,get,patch}=await mount(t,"components/PersonalBlocksPanel",{api:{meRequestsAndBlocks:async()=>old.promise}});
 await patch({api:{meRequestsAndBlocks:async()=>fixture(3)}});
 const key="personal-blocks-badge-blocked-count";assert.match(get(key).textContent,/3/);
 await flush(()=>old.resolve(fixture(1)));assert.match(get(key).textContent,/3/);
});
