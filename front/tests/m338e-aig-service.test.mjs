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
  if(id.endsWith("Toast.tsx"))return {useToast:()=>toast,ToastProvider:({children})=>children};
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
const appVersion={version:"26.12.29",build:{id:"local",revision:"a".repeat(40)}};
globalThis.__AI_GUARD_FRONTEND_IDENTITY__=appVersion;
test("E • la boîte de versions relit les deux services, restitue la divergence puis se ferme sans nouvelle lecture",async t=>{
 let phase=0;const calls=[],results=[];
 t.mock.method(globalThis,"fetch",async path=>{
   const server=path.includes("gateway")?"gateway":"dashboard";calls.push(server);
   return Response.json({...appVersion,version:phase&&server==="gateway"?"26.12.30":appVersion.version,
    component:server,schema_version:1,product:"ai-guard",deployment_mode:"local_compose"});
 });
 const {get,click,tick}=await mount(t,"components/HealthStatusPill",{onVersionsChecked:value=>results.push(value),capabilities:null});
 const trigger="header-health-pill",popup="health-diagnostic-dialog";
 await tick();get(trigger).focus();await click(trigger);assert.equal(get(popup).open,true);
 assert.equal(results.at(-1),true);assert.equal(calls.length,2);
 phase=1;await click("health-refresh-btn");await tick();assert.equal(results.at(-1),false);
 assert.equal(calls.length,4);assert.match(get(popup).textContent,/26\.12\.30/);
 await click(popup+"-close");assert.equal(get(popup).open,false);assert.equal(calls.length,4);
});
test("E • préférence d’affichage de la page d’accueil gérée par le sélecteur commun de thème",async t=>{
 const html=document.documentElement;let updates=0,light=true;
 const theme=()=>light?"light":"dark";
 window.OvptTheme={getTheme:theme,subscribe:()=>()=>{},toggle:()=>{
  light=!light;updates++;html.dataset.theme=theme();return {theme:theme()};
 }};
 t.after(()=>delete window.OvptTheme);
 const {get,click}=await mount(t,"App",{},{path:"/login"});
 await click("login-theme-toggle");assert.equal(html.dataset.theme,"dark");
 await click("login-theme-toggle");assert.equal(html.dataset.theme,"light");assert.equal(updates,2);
 assert.equal(get("login-theme-toggle").hasAttribute("style"),false);
});
test("M338-AIG-E-AIG-004 • le repli de la préférence d’affichage doit respecter la promesse sans style en ligne de la page d’accueil",async t=>{
 const html=document.documentElement;
 const {get,click}=await mount(t,"App",{},{path:"/login"});
 const before=html.dataset.theme;await click("login-theme-toggle");
 assert.notEqual(html.dataset.theme,before);assert.equal(get("login-theme-toggle").hasAttribute("style"),false);
 assert.equal(html.style.colorScheme,"");
});
