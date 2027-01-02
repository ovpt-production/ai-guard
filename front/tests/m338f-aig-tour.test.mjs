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
import {buildAiGuardTourSteps} from "../src/components/tour/ai-guard-tour-steps.ts";
import {translateMessage} from "../src/i18n/locales/index.ts";
const steps=enabled=>buildAiGuardTourSteps({hasPersonalSessionsAccess:enabled});
const next="ovpt-tour-next",prev="ovpt-tour-prev",badge="ovpt-tour-step-badge",spot="ovpt-tour-spotlight",pop="ovpt-tour-popover";
const labels=lang=>(key,params)=>translateMessage(lang,key,params);
async function walk(t,options={}){
 t.mock.timers.enable({apis:["setTimeout"]});
 const card=document.createElement("section");card.dataset.tour="personal-atelier-card";
 const action=document.createElement("button");action.textContent="Atelier";card.appendChild(action);
 const sessions=document.createElement("button");sessions.dataset.tour="personal-tab-sessions";sessions.textContent="Sessions";
 document.body.append(card,sessions);t.after(()=>{card.remove();sessions.remove();});
 for(const node of [card,sessions])node.getBoundingClientRect=()=>({top:130,left:48,width:86,height:50});
 const calls=[];
 const u=await mount(t,"components/tour/OvptGuidedTour",{productKey:"ai-guard",activeRole:"personal",isOpen:true,steps:steps(true),
 currentRoute:"/workspaces",onComplete:()=>calls.push("complete"),onClose:()=>calls.push("close"),t:labels("fr"),...options});
 const step=()=>u.get(pop).dataset.stepId;
 const tick=ms=>flush(()=>t.mock.timers.tick(ms));
 return {...u,step,tick,action,sessions,calls};
}
test("F • un double clic sur un descendant et un clic juste avant le délai ne sautent pas de carte",async t=>{
 const {action,sessions,get,step,tick,calls}=await walk(t);
 assert.equal(step(),"personal-unleash-atelier");get(spot);
 await flush(()=>{action.click();action.click();});await tick(219);assert.equal(step(),"personal-unleash-atelier");
 await flush(()=>action.click());await tick(1);assert.equal(step(),"personal-sessions-tab");
 await tick(219);assert.equal(step(),"personal-sessions-tab");
 await flush(()=>sessions.click());await tick(220);assert.equal(step(),"shared-suite-ovpt");assert.deepEqual(calls,[]);
});
test("F • revenir en arrière ou fermer le tour neutralise une progression différée et la réouverture reprend au début",async t=>{
 const {click,action,sessions,step,tick,patch,find,calls}=await walk(t);
 await click(next);await flush(()=>sessions.click());await click(prev);await tick(250);
 assert.equal(step(),"personal-unleash-atelier");await flush(()=>action.click());await patch({isOpen:false});await tick(220);
 assert.ok(!find(pop));assert.deepEqual(calls,[]);await patch({isOpen:true});assert.equal(step(),"personal-unleash-atelier");
});
test("F • la dernière étape conserve son numéro quand seul le texte change",async t=>{
 const {click,patch,step,get,calls}=await walk(t);await click(next);await click(next);
 const title=get("ovpt-tour-title").textContent;await patch({t:labels("en")});
 assert.equal(step(),"shared-suite-ovpt");assert.match(get(badge).textContent,/3.*3/);assert.notEqual(get("ovpt-tour-title").textContent,title);
 await click(next);assert.deepEqual(calls,["complete","close"]);
});
test("M338-AIG-F-AIG-005 • la disparition de l’étape optionnelle ne doit pas produire un numéro supérieur au nombre d’étapes",async t=>{
 const {click,patch,step,get}=await walk(t);await click(next);await click(next);
 assert.equal(step(),"shared-suite-ovpt");assert.match(get(badge).textContent,/3.*3/);await patch({steps:steps(false)});
 const [current,total]=get(badge).textContent.match(/\d+/g).map(Number);
 assert.deepEqual({step:step(),current,total},{step:"shared-suite-ovpt",current:2,total:2});
});
