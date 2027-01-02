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
import {makeSummary,trendsCtx} from "./r2-view-harness.mjs";
const ready=data=>({status:"ready",coverage:"complete_registry",data});
function snapshot(win){
 const s=makeSummary(win,stamp,23);
 s.mode="administration";
 Object.assign(s.sections,{
  workers:ready({by_state:{running:"3",in_doubt:"2",stopping:"1"},runtime_inventory:"unknown",quota_held:"6",groups_complete:true,groups:[]}),
  quota:ready({max_active_workers:"10",max_cpu_millis:"20000",max_memory_bytes:"5368709120",
   held_workers:"6",held_cpu_millis:"9000",held_memory_bytes:"2147483648"}),
  usage:ready({allocations:"7",duration_ns:"91000000000",cpu_millicore_nanoseconds:"2000000000",
    memory_byte_nanoseconds:"2147483648000000000",method_version:1,billable:false})
 });
 return s;
}
const current={...admin(),id:trendsCtx.id};
test("E • l’indicateur de flotte déplie son périmètre et le calcul des allocations garde son état lors du passage en anglais",async t=>{
 const req=[];
 const api={summary:async win=>{req.push(win);return snapshot(win);},guardTelemetry:async()=>null};
 const {el,get,find,click,lang}=await mount(t,"views/OverviewView",{api,context:current,refreshSignal:0,onboardingDismissed:true,
 onNavigate(){},onAccessDoubt(){}},{path:"/overview?period=24h"});
 const a="overview-disclosure-registry-scope-details",b="overview-usage-method-toggle";
 const registry=get("overview-workers-scope-details"),method=get(b).closest("details");
 assert.equal(registry.open,false);assert.equal(method.open,false);
 await click(a);assert.equal(registry.open,true);assert.match(registry.querySelector("p").textContent,/6 états inclus.*inconnu/i);
 await click(b);assert.equal(method.open,true);assert.match(method.querySelector("p").textContent,/1/);
 const labels=[get(a).textContent,get(b).textContent];
 await lang("en");assert.equal(registry.open,true);assert.equal(method.open,true);
 assert.notEqual(get(a).textContent,labels[0]);assert.notEqual(get(b).textContent,labels[1]);
 await click(a);await click(b);assert.equal(registry.open,false);assert.equal(method.open,false);
 await click("overview-period-1h");assert.ok(!find(b));await click("overview-period-7d");assert.equal(req.at(-1),"7d");
 assert.equal(get(b).closest("details").open,false);
});
test("E • l’historique des actions affiche trois puis cinq références, réduit la liste en anglais et ne confond pas absence et non-mesure",async t=>{
 const recent=Array.from({length:5},(_,i)=>({revocation_id:marker(50+i),active:i===1,subject_kind:"workspace",subject_label:"Atelier "+i,
 reason:"Rapport "+i,actor_display_name:"Office",revoked_at:new Date(Date.parse(stamp)-1000*i).toISOString()}));
 const telemetry={egress:{blocked_count:2,allowed_count:1,active_grants:4},kill_switches:{active_count:1,total_count:5,recent}};
 const {ui,get,click,lang,patch,find}=await mount(t,"components/charts/EgressKillSwitchPanel",{telemetry});
 const button="egress-killswitch-toggle-recent",list="egress-killswitch-recent-list";
 const verify=(n,open)=>{
  assert.equal(get(button).getAttribute("aria-expanded"),String(open));assert.equal(get(button).getAttribute("aria-controls"),get(list).id);
  assert.equal(get(list).children.length,n);assert.match(get(list).textContent,/Rapport 0/);
 };
 verify(3,false);assert.doesNotMatch(get(list).textContent,/Rapport 4/);
 await click(button);verify(5,true);assert.match(get(list).textContent,/Rapport 4/);
 await lang("en");verify(5,true);await click(button);verify(3,false);
 await patch({telemetry:{...telemetry,coverage:{kill_switches:{status:"unavailable",truncated:false}}}});
 assert.ok(!find(list));get("egress-panel-killswitch-unavailable");
 await patch({telemetry:{...telemetry,kill_switches:{active_count:0,total_count:0,recent:[]}}});
 assert.equal(get("egress-panel-killswitch-value").textContent,"0");assert.ok(!find("egress-panel-killswitch-unavailable"));
});
test("E • le détail d’un résultat local reste repliable et traduit chacune de ses lignes sans nouvelle requête",async t=>{
 const recorded=[];
 const api={simulatePolicy:async form=>{recorded.push(form.target);return {verdict:"require_approval",summary_fr:"Analyse",summary_en:"Review",
  reason_code:"review",checks:[{layer:"model",outcome:"pass",message_fr:"Fichier reconnu",message_en:"File recognized"},
   {layer:"model",outcome:"require_approval",message_fr:"Examen en attente",message_en:"Review pending"}]};}};
 const {get,find,click,type,lang}=await mount(t,"components/ActionSimulatorModal",{api,capabilities:null,syncUrl:false},
  {name:"PolicySimulatorWorkspace",path:"/simulator"});
 const trace="simulator-trace-details",summary="action-simulator-disclosure-trace-summary";
 assert.ok(!find(trace));await type("simulator-target-input","atelier.invalid:443");await click("simulator-run-btn");
 assert.equal(get(trace).open,false);assert.equal(get(summary).parentNode===get(trace),true);
 await click(summary);assert.equal(get(trace).open,true);assert.equal(get(trace).querySelectorAll("li").length,2);
 assert.match(get(trace).textContent,/Fichier reconnu/);await lang("en");assert.match(get(trace).textContent,/Review pending/);
 await click(summary);assert.equal(get(trace).open,false);assert.deepEqual(recorded,["atelier.invalid:443"]);
});
const item=(i,at=stamp)=>({id:marker(i),host:"atelier-"+i+".invalid",port:443,protocol:"https",destination:"atelier-"+i+".invalid:443",
 workspace_id:marker(100+i),workspace_label:"Bureau "+i,reason_code:"review",observed_at:at,can_request_open:true,kind:"workspace"});
const personal=blocks=>({summary:{blocked_count:blocks.length,pending_requests_count:0,resolved_count:0},blocks,requests:[]});
test("E • une interruption est visible, la relance remplace les lignes et le raccourci de saisie reprend la référence choisie",async t=>{
 let n=0;
 const api={meRequestsAndBlocks:async()=>{if(++n===1)throw new Error("Liste indisponible");return n===2?personal([item(1),item(2)]):personal([item(3)]);}};
 const {get,find,click}=await mount(t,"components/PersonalBlocksPanel",{api});
 const refresh="personal-blocks-btn-refresh";
 assert.match(get("personal-blocks-alert").textContent,/Liste indisponible/);
 await click(refresh);assert.ok(!find("personal-blocks-alert"));assert.match(get("personal-blocks-badge-blocked-count").textContent,/2/);
 await click("m321-personal-request-open-"+marker(2));assert.equal(get("m321-personal-request-host").value,"atelier-2.invalid");
 await click(refresh);assert.ok(!find("m321-personal-block-"+marker(2)));get("m321-personal-block-"+marker(3));
 assert.equal(n,3);
});
test("M338-AIG-E-AIG-002 • la date d’une activité personnelle doit suivre la langue d’affichage de la carte",async t=>{
 const api={meRequestsAndBlocks:async()=>personal([item(8)])};
 const {get,lang}=await mount(t,"components/PersonalBlocksPanel",{api});
 const row="m321-personal-block-"+marker(8),cmd="m321-personal-request-open-"+marker(8);
 const action=get(cmd).textContent;
 const label=()=>get(row).textContent.replace(get(cmd).textContent,"");
 const fr=label();await lang("en");assert.notEqual(get(cmd).textContent,action);
 const en=label();assert.deepEqual([fr.includes(stamp),en.includes(stamp),fr===en],[false,false,false]);
});
