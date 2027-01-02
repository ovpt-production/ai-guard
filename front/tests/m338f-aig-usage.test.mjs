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
import {adminContext,workersPage,resourcesPage,brokersPage,fleetWorker} from "./supervision-fixtures.mjs";
import {formatVcpuSecondsExact} from "../src/human-display.ts";
const period=p=>"m321-usage-period-"+p,ws="m321-usage-ws-filter",trace="m321-usage-trace-filter",apply="m321-usage-apply-filters";
const exportCsv="m321-usage-export-csv",banner="usage-error-banner";
test("F • le calcul français et anglais restitue sans arrondi les millièmes très fins et un total supérieur à la précision flottante",()=>{
 for(const [lang,sep]of [["fr",","],["en","."]]){
  assert.equal(formatVcpuSecondsExact("0",lang),"0 vCPU·s");
  assert.equal(formatVcpuSecondsExact("1",lang),"0"+sep+"000000000001 vCPU·s");
  assert.equal(formatVcpuSecondsExact("1234567890123",lang),"1"+sep+"234567890123 vCPU·s");
  const huge=9007199254740993n*1000000000000n+25n;
  assert.equal(formatVcpuSecondsExact(huge.toString(),lang),new Intl.NumberFormat(lang).format(9007199254740993n)+sep+"000000000025 vCPU·s");
 }
});
test("F • un lien appliqué retrouve la période, le dossier et la trace sur un montage neuf",async t=>{
 const reads=[];const usage=async(c,s,n,filter)=>{reads.push(filter);return page(1);};
 const a=await dashboard(t,{usage});
 await a.type(ws," Nord ");await a.type(trace," dossier-3 ");await a.click(period("7d"));
 const path=window.location.pathname+window.location.search;await a.close();
 const b=await dashboard(t,{usage},{},path);
 assert.equal(b.get(ws).value,"Nord");assert.equal(b.get(trace).value,"dossier-3");
 assert.deepEqual(reads.at(-1),{period:"7d",ws:"Nord",trace:"dossier-3"});
});
async function destination(t,path){
 const item=fleetWorker(1,{worker_id:allocation(1).worker_id,display_name:"Conversion Nord"});
 const props={api:{workers:async()=>workersPage([item]),brokers:async()=>brokersPage([]),resources:async()=>resourcesPage([])},
  context:adminContext(),principal,refreshSignal:0};
 return mount(t,"views/SupervisionView",props,{path});
}
test("F • la supervision retrouve la ligne via son nom humain et via la cible de détail",async t=>{
 const expected=allocation(1).worker_id;
 const source=await destination(t,"/supervision?q=Conversion");source.get("supervision-btn-inspect-item-"+expected);
 await source.close();const jump=await destination(t,"/supervision?dk=worker&di="+expected);
 const drawer=jump.get("supervision-inspection-drawer");assert.equal(drawer.open,true);assert.match(drawer.textContent,/Conversion Nord/);
});
test("M338-AIG-F-AIG-017 • revenir dans l’historique doit relire les filtres même si la position paginée ne change pas",async t=>{
 const reads=[];const {get,type,click}=await dashboard(t,{usage:async(c,s,n,filter)=>{reads.push(filter);return page(1);}});
 await type(ws,"Nord");await type(trace,"dossier-3");await click(period("7d"));
 await type(ws,"Sud");await type(trace,"dossier-4");await click(period("90d"));
 assert.deepEqual(reads.at(-1),{period:"90d",ws:"Sud",trace:"dossier-4"});
 const returned=new Promise(resolve=>window.addEventListener("popstate",resolve,{once:true}));
 await act(async()=>{window.history.back();await returned;});
 const url=new URL(window.location.href);assert.equal(url.searchParams.get("ws"),"Nord");
 assert.deepEqual({ws:get(ws).value,trace:get(trace).value,read:reads.at(-1)},
  {ws:"Nord",trace:"dossier-3",read:{period:"7d",ws:"Nord",trace:"dossier-3"}});
});
test("M338-AIG-F-AIG-018 • le lien envoyé par la consommation ne doit pas masquer l’agent demandé dans la supervision",async t=>{
 const links=[];const a=await dashboard(t,{usage:async()=>page(1)},{onNavigate:x=>links.push(x)});
 const row=allocation(1);await a.click("m321-usage-open-supervision-"+row.attempt_id);
 assert.equal(links.length,1);assert.ok(links[0].includes(row.worker_id));await a.close();
 const b=await destination(t,links[0]);const control=b.find("supervision-btn-inspect-item-"+row.worker_id);
 assert.ok(control||b.get("supervision-inspection-drawer").open,"aucun agent visible alors que la réponse contient la référence visée");
});
async function downloads(t){
 const files=[],requests=[],reads=[];
 const handler=e=>{const link=e.target.closest?.("a[download]");if(link){e.preventDefault();files.push(link.download);}};
 document.addEventListener("click",handler,true);t.after(()=>document.removeEventListener("click",handler,true));
 const api={usage:async()=>{reads.push(true);return page(1);},usageExport:async req=>{
  requests.push(req);if(requests.length===1)throw new Error("Export interrompu");return new Blob(["Nom\nRapport\n"],{type:"text/csv"});
 }};
 const scope=await dashboard(t,api,{},"/usage?period=7d&ws=Nord");await scope.click(exportCsv);
 assert.match(scope.get(banner).textContent,/Export interrompu/);assert.equal(files.length,0);
 return {...scope,files,requests,reads};
}
test("F • relancer explicitement l’export conserve le format et les critères appliqués",async t=>{
 const {click,files,requests}=await downloads(t);await click(exportCsv);
 assert.equal(requests.length,2);assert.deepEqual(requests[0],requests[1]);assert.deepEqual(files,["ai-guard-usage-7d.csv"]);
});
test("M338-AIG-F-AIG-019 • Réessayer dans le bandeau d’export doit réessayer cet export",async t=>{
 const {get,click,files,requests,reads}=await downloads(t);
 await click("usage-allocations-retry");
 assert.deepEqual({exports:requests.length,files,reads:reads.length},{exports:2,files:["ai-guard-usage-7d.csv"],reads:1});
});
test("M338-AIG-F-AIG-020 • un nouvel export réussi doit lever l’erreur précédente de téléchargement",async t=>{
 const {find,click,files}=await downloads(t);await click(exportCsv);
 assert.deepEqual(files,["ai-guard-usage-7d.csv"]);assert.ok(!find(banner)?.textContent.includes("Export interrompu"));
});
