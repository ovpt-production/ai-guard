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
import {event,page} from "./human-fixtures.mjs";
const subject=(i,role,name,decision)=>({metadata:{...event().metadata,id:marker(i),actor_display_name:role,
 resource:{kind:"session",resource_id:marker(100+i)},resource_display_name:name,decision,received_at:stamp,
 data_workspace_slug:"equipe-"+i,data_workspace_id:marker(400+i)},content:null});
const north=subject(1,"Anaïs, D.","Relecture Nord","review"),south=subject(2,"Bureau Sud","Relecture Sud","allow");
const packet=items=>page("office",items,{live_cursor:null});
async function journal(t,extra={},path="/audit"){
 const api={recentEvents:async()=>packet([north,south]),events:async()=>packet([north]),...extra};
 return mount(t,"views/JournalView",{context:admin(),api,refreshSignal:0},{path});
}
const menu="journal-export-menu",search="journal-search-input",panel="journal-inspection-drawer";
const id=name=>"m321-journal-server-"+name;
const submit=id("submit"),query=id("q"),trace=id("trace"),space=id("ws"),more=id("more"),results=id("results");
const reset="journal-btn-reset-server-filter";
const list=(items,next_cursor=null)=>({...packet(items),next_cursor,has_more:!!next_cursor});
const row=i=>subject(i,"Bureau "+i,"Rapport "+i,"review");
const count=el=>el.querySelectorAll("ul li").length;
test("F • cinq pages vides sont bornées et la continuation manuelle complète précisément la recherche",async t=>{
 const requests=[];
 const {get,find,click,type}=await journal(t,{events:async req=>{
  requests.push(req);
  return requests.length<=5?list([],"suivante-"+requests.length):list([row(22)]);
 }});
 await type(query,"  Relecture  ");await type(trace,"Trace A");await type(space,"Nord");await click("journal-filter-review");
 await click(submit);assert.equal(requests.length,5);get(more);await click(more);
 assert.deepEqual(requests.map(r=>r.cursor??null),[null,"suivante-1","suivante-2","suivante-3","suivante-4","suivante-5"]);
 assert.ok(requests.every(r=>r.q==="Relecture"&&r.trace==="Trace A"&&r.ws==="Nord"&&r.decision==="review"));
 assert.equal(count(get(results)),1);assert.ok(!find(more));await click("journal-btn-inspect-item-0");
 assert.equal(new URL(window.location.href).pathname,"/audit/"+marker(22));
});
test("F • réinitialiser une continuation en vol empêche son retour tardif et libère la nouvelle recherche",async t=>{
 const late=deferred();const calls=[];
 const {get,find,click,type}=await journal(t,{events:async req=>{
  calls.push(req.cursor??req.q);if(req.cursor==="old")return late.promise;
  if(req.cursor==="new")return list([row(12)]);
  return req.q==="A"?list([row(1)],"old"):list([row(11)],"new");
 }});
 await type(query,"A");await click(submit);await click(more);assert.equal(get(more).getAttribute("aria-busy"),"true");
 await click(reset);assert.ok(!find(results));await type(query,"B");await click(submit);
 await flush(()=>late.resolve(list([row(2)])));assert.equal(count(get(results)),1);assert.equal(get(more).getAttribute("aria-busy"),null);
 await click(more);assert.equal(count(get(results)),2);assert.deepEqual(calls,["A","old","B","new"]);
});
test("F • une erreur de continuation préserve le premier lot et la commande réessaie le même curseur",async t=>{
 const reads=[],errors=[];t.mock.method(toast,"error",message=>errors.push(message));
 const {get,find,click}=await journal(t,{events:async r=>{
  reads.push(r.cursor??null);if(reads.length===2)throw new Error("réponse interrompue");
  return r.cursor?list([row(3)]):list([row(2)],"page2");
 }});
 await click(submit);await click(more);assert.equal(count(get(results)),1);assert.equal(errors.length,1);
 assert.equal(get(more).getAttribute("aria-busy"),null);await click(more);assert.ok(!find(more));
 assert.deepEqual(reads,[null,"page2","page2"]);assert.equal(count(get(results)),2);
});
test("M338-AIG-F-AIG-009 • une nouvelle recherche directe doit libérer le bouton de continuation quand l’ancienne réponse arrive",async t=>{
 const late=deferred();const calls=[];
 const {get,find,click,type}=await journal(t,{events:async req=>{
  calls.push(req.cursor??req.q);if(req.cursor==="old")return late.promise;
  if(req.cursor==="new")return list([row(21)]);
  return req.q==="A"?list([row(1)],"old"):list([row(20)],"new");
 }});
 await type(query,"A");await click(submit);await click(more);assert.equal(get(more).getAttribute("aria-busy"),"true");
 await type(query,"B");await click(submit);assert.equal(count(get(results)),1);
 await flush(()=>late.resolve(list([row(2)])));await click(more);
 assert.deepEqual({calls,rows:count(get(results))},{calls:["A","old","B","new"],rows:2});
});
test("M338-AIG-F-AIG-010 • modifier le brouillon de recherche ne doit pas combiner son texte avec le curseur du résultat précédent",async t=>{
 const queries=[];const {get,find,click,type}=await journal(t,{events:async req=>{
  queries.push([req.q,req.cursor??null]);return req.cursor?list([req.q==="Nord"?row(5):south]):list([north],"nord-2");
 }});
 await type(query,"Nord");await click(submit);assert.equal(count(get(results)),1);await type(query,"Sud");
 if(find(more)&&!get(more).disabled)await click(more);
 assert.equal(queries.some(([q,cursor])=>q==="Sud"&&cursor==="nord-2"),false);
});
test("M338-AIG-F-AIG-011 • la continuation ne doit pas dupliquer une ligne déjà visible sur la page précédente",async t=>{
 const {get,click}=await journal(t,{events:async r=>r.cursor?list([row(2),row(3)]):list([row(1),row(2)],"page2")});
 await click(submit);assert.equal(count(get(results)),2);await click(more);
 assert.equal(count(get(results)),3);
});
test("M338-AIG-F-AIG-012 • effacer une trace de l’adresse entrante doit rester effectif lors du remontage de la vue",async t=>{
 const ui=await journal(t,{},"/audit?trace=trace-4&decision=review");
 assert.equal(ui.get(trace).value,"trace-4");await ui.click(submit);await ui.click(reset);
 assert.equal(ui.get(trace).value,"");const location=window.location.pathname+window.location.search;await ui.close();
 const fresh=await journal(t,{},location);assert.equal(fresh.get("journal-filter-review").getAttribute("aria-pressed"),"true");
 assert.equal(fresh.get(trace).value,"");
});
