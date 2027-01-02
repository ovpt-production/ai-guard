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
import {quotaBody,usagePage} from "./admin-fixtures.mjs";
import {HumanApiError} from "../src/human-api.ts";
const ctx=admin(),next="usage-page-next",size="usage-page-size",read="allocation-read-at",warning="usage-allocations-status";
const allocation=i=>({attempt_id:marker(50+i),worker_id:marker(90+i),terminal_observation_id:marker(100+i),
 started_at:stamp,finished_at:"2027-01-01T10:00:02Z",duration_ns:"2000000000",
 cpu_millicore_nanoseconds:"2000000000000",memory_byte_nanoseconds:"2147483648000000000",method_version:1,billable:false,
 source:{authority_id:"office",runtime_kind:i===1?"podman":"docker",container_id:"synthetic",spec_hash:"a".repeat(64),provenance:"observed"}});
const page=(i,at=stamp,more=null)=>usagePage(ctx.id,{items:[allocation(i)],evaluated_at:at,next_cursor:more,has_more:!!more});
const timeout=()=>new DOMException("lecture interrompue","TimeoutError");
const dashboard=(t,stubs={},props={},path="/usage")=>mount(t,"views/UsageView",{api:{quota:async()=>quotaBody(ctx.id),...stubs},
 context:ctx,refreshSignal:0,...props},{path});
for(const [title,first,problem,quotaFails,keep] of [
 ["délai de réponse",page(1),timeout(),null,true],
 ["408 avec quota en délai",page(1),new HumanApiError(408,"request_timeout","délai"),timeout(),true],
 ["504 avec budget normal",page(1),new HumanApiError(504,"request_timeout","délai"),null,true],
 ["délai sur page vide",usagePage(ctx.id),timeout(),null,false],
 ["erreur de lecture",page(1),new Error("panne"),null,false],
 ["quota indisponible",page(1),timeout(),new Error("panne quota"),false],
 ["relance non admise",page(1),new HumanApiError(504,"request_timeout","délai","contact_operator"),null,false]
]){
 test("E • horodatage de consommation après "+title,async t=>{
  let phase=1;
  const {el,get,find,click,patch}=await dashboard(t,{quota:async()=>{
   if(phase===2&&quotaFails)throw quotaFails;return quotaBody(ctx.id);
  },usage:async()=>{if(phase===1)return first;if(phase===2)throw problem;return page(2,"2027-01-01T10:01:00Z");}});
  assert.equal(get(read).dateTime,first.evaluated_at);assert.ok(!get(warning).querySelector("strong"));
  phase=2;await patch({refreshSignal:1});
  assert.equal(get("usage-error-banner").getAttribute("role"),"alert");
  assert.equal(!!find(read),keep);assert.equal(!!find(warning)?.querySelector("strong"),keep);
  assert.equal(!!find("usage-worker-ref"),keep);assert.equal(!!find("usage-empty-no-allocations-title"),false);
  if(keep)assert.equal(get(read).dateTime,first.evaluated_at);
  phase=3;await click("usage-allocations-retry");
  assert.equal(get(read).dateTime,"2027-01-01T10:01:00Z");assert.ok(!get(warning).querySelector("strong"));
 });
}
test("E • une navigation vers le curseur suivant qui expire ne doit pas dater cette page avec la lecture précédente",async t=>{
 const seen=[];
 const {get,find,click}=await dashboard(t,{usage:async cursor=>{
  seen.push(cursor);if(cursor&&seen.length===2)throw timeout();return cursor?page(2,"2027-01-01T10:02:00Z"):page(1,stamp,"page-2");
 }});
 await click(next);assert.ok(!find(read));assert.ok(!find("usage-worker-ref"));get("usage-error-banner");
 await click("usage-allocations-retry");assert.equal(get(read).dateTime,"2027-01-01T10:02:00Z");
 assert.deepEqual(seen,[null,"page-2","page-2"]);assert.match(get("usage-page-indicator").textContent,/2/);
});
test("E • revenir à la consommation par navigation mémoire, puis ouvrir une page neuve dans un autre espace",async t=>{
 let saved=null;const reads=[];
 const api={usage:async(cursor,signal,limit)=>{
  reads.push([limit,cursor]);return cursor?page(2):page(1,stamp,"plus");
 }};
 const first=await dashboard(t,api,{onNavigationChange:x=>{saved=x;}});
 assert.deepEqual([...first.get(size).options].map(x=>x.value),["1","10","25","50"]);
 await first.type(size,"10");await first.click(next);assert.deepEqual(saved,{limit:10,cursors:[null,"plus"]});
 await first.close();const selection=await dashboard(t,api,{navigation:saved});
 assert.equal(selection.get(size).value,"10");assert.match(selection.get("usage-page-indicator").textContent,/2/);
 assert.deepEqual(reads.at(-1),[10,"plus"]);await selection.close();
 const other=await dashboard(t,api,{context:{...ctx,id:"autre"}});
 assert.deepEqual(reads.at(-1),[50,null]);assert.equal(other.get(size).value,"50");
 assert.equal(other.get("usage-page-first").getAttribute("aria-disabled"),"true");
});
