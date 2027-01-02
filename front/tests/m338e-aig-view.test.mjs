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
// Only page state, list filters and unsubmitted drafts are exercised here.
const ctx={...admin(),operations:catalogue({resources_read:organization,egress_policies_read:organization,
 egress_attempts_read:organization,egress_summary_read:organization,egress_grants_read:organization,
 egress_grant_approve:["granted","tenant","available"]})};
const destinations=Array.from({length:10},(_,i)=>({host:"report"+i+".example.org",port:i===3?8080:443,protocol:i===3?"http":"https"}));
const entry={policy_id:"example-1",session_id:"tenant",session_label:"Bureau Nord",owner_display_name:"Office",
 revision:"7",status:"active",default_action:"deny",destinations,updated_at:stamp,can_manage:true};
const empty={items:[],has_more:false,evaluated_at:stamp};
const summary={denied_attempts:0,direct_drops:0,active_policies:1,revoking_policies:0,pending_reviews:0,
 active_grants:0,allowed_attempts:0,evaluated_at:stamp};
const wizard="egress-wizard-modal",ttl="egress-wizard-ttl-select",cancel="egress-wizard-cancel-btn";
const save="egress-wizard-save-draft-close",resume="egress-wizard-resume-draft-btn";
async function activity(t,{pages=[entry],stubs={},path="/egress"}={}){
 const reads=[],jumps=[];
 const api={resources:async()=>empty,egressPolicies:async()=>{reads.push("list");return {...empty,items:pages};},egressSummary:async()=>summary,
 egressAttempts:async q=>{reads.push(["activity",q.outcome]);return empty;},egressGrants:async()=>{reads.push("entries");return empty;},...stubs};
 const a=await mount(t,"views/EgressView",{api,context:ctx,principal,refreshSignal:0,capabilities:null,
  onOpenFullSimulator:target=>jumps.push(target)},{path});
 const tab=async kind=>{const el=a.get("egress-tab-"+kind);await flush(()=>el.dispatchEvent(new MouseEvent("mousedown",{button:0,bubbles:true,cancelable:true})));
  assert.equal(el.getAttribute("aria-selected"),"true");assert.equal(a.get("egress-tabpanel-"+kind).hidden,false);};
 return {...a,tab,reads,jumps};
}
test("E • réduire et développer dix éléments, filtrer par deux critères puis ouvrir le détail et sa commande de reprise",async t=>{
 const {el,get,find,click,type,lang,reads,jumps}=await activity(t);
 const expand="egress-toggle-expand",list=()=>[...el.querySelectorAll('[data-testid="egress-dest-pill"]')];
 assert.equal(list().length,8);await click(expand);assert.equal(get(expand).getAttribute("aria-expanded"),"true");assert.equal(list().length,10);
 await click(expand);assert.equal(list().length,8);
 await click("egress-proto-http");assert.equal(list().length,1);assert.match(list()[0].textContent,/report3/);
 await type("egress-dest-search","report7");assert.equal(list().length,0);
 await click("egress-proto-all");assert.equal(list().length,1);assert.match(list()[0].textContent,/report7/);assert.deepEqual(reads,["list"]);
 await click("egress-inspect-btn");assert.equal(get("egress-inspection-drawer").open,true);
 assert.equal(get("egress-inspection-drawer-tech-details-toggle").getAttribute("aria-expanded"),"false");
 await click("m321-egress-drawer-replay-sim");assert.equal(get("egress-inspection-drawer").open,false);
 assert.deepEqual(jumps,["report0.example.org:443"]);
});
test("E • ouvrir les actions de la ligne, dupliquer en brouillon, relire la liste sauvegardée puis supprimer ce seul brouillon",async t=>{
 const {el,get,find,press,click,type,reads}=await activity(t);
 const key="egress-policy-actions-menu";
 await press(key,"ArrowDown");assert.equal(get(key).getAttribute("aria-expanded"),"true");
 await click("egress-duplicate-btn");assert.equal(get(wizard).open,true);assert.equal(window.location.pathname,"/egress/new");
 await type(ttl,"4");await click(cancel);await click(save);assert.equal(get(wizard).open,false);get(resume);
 await click(resume);assert.equal(get(ttl).value,"4");assert.match(get("egress-wizard-remove-dest-9").parentNode.textContent,/report9/);
 await click(cancel);assert.equal(get(wizard).open,false);
 await click("egress-wizard-clear-saved-draft-btn");assert.ok(!find(resume));assert.equal(window.location.pathname,"/egress");assert.deepEqual(reads,["list"]);
});
test("E • depuis l’état vide, ouvrir un assistant vide puis un modèle proposé en conservant la langue et sans validation",async t=>{
 const {get,click,reads}=await activity(t,{pages:[],path:"/egress?lang=en"});
 await click("egress-empty-open-wizard");assert.equal(get(wizard).open,true);
 await click(cancel);assert.equal(get(wizard).open,false);
 await click("egress-starter-strict");assert.equal(get("egress-preset-strict").getAttribute("aria-pressed"),"true");
 assert.equal(get(ttl).value,"1");await click(cancel);assert.equal(get(wizard).open,false);
 assert.equal(new URL(window.location.href).searchParams.get("lang"),"en");assert.deepEqual(reads,["list"]);
});
test("E • résumé interrompu, relance du seul résumé et navigation par les onglets de listes",async t=>{
 let n=0;
 const {el,get,find,click,tab,reads}=await activity(t,{stubs:{egressSummary:async()=>{if(++n===1)throw new Error("Lecture interrompue");return summary;}}});
 get("egress-summary-error-alert");await click("egress-summary-retry-btn");assert.equal(n,2);assert.ok(!find("egress-summary-error-alert"));
 get("egress-summary-kpi-grid");assert.deepEqual(reads,["list"]);
 await click("egress-pole-traffic");await tab("attempts");assert.equal(new URL(window.location.href).searchParams.get("tab"),"attempts");
 await tab("denied");assert.equal(new URL(window.location.href).searchParams.get("tab"),"denied");
 await click("egress-pole-policies");await click("egress-pole-traffic");
 assert.equal(get("egress-tab-denied").getAttribute("aria-selected"),"true");
});
test("E • la zone de simulation pliable ouvre la vue complète sans changer le dépliage et la referme à la demande",async t=>{
 const {get,click,jumps,reads}=await activity(t);
 const panel="egress-inline-simulator-disclosure",toggle="egress-disclosure-test-a-network";
 assert.equal(get(panel).open,false);await click(toggle);assert.equal(get(panel).open,true);
 assert.equal(get("egress-sim-form").closest("details")===get(panel),true);
 await click("egress-open-full-simulator");assert.deepEqual(jumps,[undefined]);assert.equal(get(panel).open,true);
 await click(toggle);assert.equal(get(panel).open,false);assert.deepEqual(reads,["list"]);
});
test("E • retour depuis une page neuve, restaurer le bon assistant et fermer sans validation",async t=>{
 const {get,click,back,find}=await activity(t);
 await click("egress-open-wizard");assert.equal(get(wizard).open,true);assert.equal(window.location.pathname,"/egress/new");
 await click(wizard+"-close");assert.equal(get(wizard).open,false);assert.equal(window.location.pathname,"/egress");
 await back("/egress/new");assert.equal(get(wizard).open,true);
 await back("/egress");assert.equal(get(wizard).open,false);
});
test("E • le raccourci de saisie depuis la liste temporaire ouvre un brouillon non soumis puis le ferme sans altérer la liste",async t=>{
 const {get,find,click,tab,reads}=await activity(t,{path:"/egress?tab=grants"});
 await click("egress-grants-create-btn");assert.equal(get(wizard).open,true);get("egress-wizard-step-1");
 const entry=get("egress-wizard-intent-banner").textContent;assert.match(entry,/temporaire/i);
 const n=reads.length;await click(cancel);assert.equal(get(wizard).open,false);assert.equal(n,reads.length);
});
