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
import {resource} from "./human-fixtures.mjs";
import {parsePersistentSessionCheckpoint} from "../src/persistent-sessions-model.ts";
const flags=(enabled=true,mode=true)=>({deployment_mode:mode?"enterprise":"local_compose",
 features:{aifm_mode2_enabled:mode,persistent_sessions_enabled:enabled},catalog:{worker_images:[],ai_providers:[]}});
const grant=["granted","own_and_shared","available"];
const personal={...context(),capabilities:["read_metadata","stop_session"],
 operations:catalogue({resources_read:grant,session_launch_prepare:grant,session_launch:grant,session_message_send:grant})};
const record=(n,state="running")=>({session_id:marker(n),state,hardening:{cpus_millicores:500,memory_mb:512,pids_limit:128},
 schema_version:"1",image_ref:"example.invalid/work:"+n,container_name:"office"+n,container_id:"container-"+n,
 workspace_volume:"volume-"+n,created_at_ms:1798800000000,created_at:1798800000,exec_count:0,checkpoint_count:0});
const manager=(t,stubs={},props={},path="/workspaces?tab=sessions")=>mount(t,"views/SessionsView",
 {api:{resources:async()=>({items:[],next_cursor:null}),workers:async()=>({items:[]}),listPersistentWorkspaces:async()=>[],
  sessionTargets:async()=>({items:[],next_cursor:null}),persistentSessions:async()=>[record(10),record(11)],
  sessionConversation:async id=>({session_id:id,status:"active",input_epoch:1,expires_at:"2099-01-01T10:00:00Z",messages:[]}),...stubs},
  context:personal,principal,refreshSignal:0,capabilities:flags(),...props},{path});
const selected=n=>"sessions-btn-button-item-"+marker(n);
test("E • activer et retirer la capacité de session persistante entre deux relectures",async t=>{
 let n=0;const {get,find,click,patch}=await manager(t,{persistentSessions:async()=>{n++;return [];}},{capabilities:flags(false)});
 assert.ok(!find("ps-open-wizard-btn"));assert.equal(n,0);
 await patch({capabilities:flags(),refreshSignal:1});await click("ps-open-wizard-btn");
 assert.equal(get("persistent-session-wizard").open,true);get("ps-wizard-step-1");
 await click("persistent-session-wizard-btn-close");assert.equal(get("persistent-session-wizard").open,false);
 await patch({capabilities:flags(false),refreshSignal:2});assert.ok(!find("ps-open-wizard-btn"));assert.equal(n,1);
});
test("E • après interruption de lecture, la nouvelle tentative refuse la réponse plus ancienne et garde la session suivante",async t=>{
 const old=deferred();let count=0,stale;
 const {get,click,patch,find}=await manager(t,{resources:async(cursor,signal)=>{
  ++count;if(count===1)throw new Error("Liste indisponible");if(count===2){stale=signal;return old.promise;}
  return {items:[resource(secondUuid)]};
 }});
 assert.match(get("sessions-load-error").textContent,/Liste indisponible/);await click("sessions-btn-retry");
 await patch({refreshSignal:1});assert.equal(stale.aborted,true);assert.ok(!find("sessions-load-error"));
 await flush(()=>old.resolve({items:[resource(uuid)]}));assert.equal(count,3);
 assert.equal(new URL(window.location.href).searchParams.get("session"),secondUuid);
});
test("E • la référence du conteneur et les données de session restent derrière le volet technique volontairement déplié",async t=>{
 const {get,click,el}=await manager(t);const drawer="ps-inspection-drawer",toggle=drawer+"-tech-details-toggle";
 await click("ps-inspect-btn");assert.equal(get(drawer).open,true);assert.equal(get(toggle).getAttribute("aria-expanded"),"false");
 assert.ok(!get(drawer).querySelector("pre"));assert.ok(!get(drawer).textContent.includes("container-10"));
 await click(toggle);assert.equal(get(toggle).getAttribute("aria-expanded"),"true");
 const data=JSON.parse(get(drawer).querySelector("pre").textContent);assert.equal(data.session_id,marker(10));assert.equal(data.container_id,"container-10");
 await click(toggle);assert.ok(!get(drawer).querySelector("pre"));await click(drawer+"-close");assert.equal(get(drawer).open,false);
});
test("E • saisie structurée conservée par session, erreur de guillemet et traitement interrompu hors ligne",async t=>{
 const calls=[];const field="ps-exec-input";
 const {get,find,click,type}=await manager(t,{execPersistentSession:async(id,args)=>{calls.push([id,args]);
  if(calls.length===1)throw new Error("interruption");
  return {session_id:id,exec_seq:1,exit_code:4,stdout:"",stderr:"Rapport incomplet",stdout_truncated:false,stderr_truncated:true,duration_ms:12};
 }});
 await type(field,'rapport "page 1');await click("ps-exec-submit");get("ps-exec-error");assert.deepEqual(calls,[]);
 await type(field,'rapport "page 1"');await click(selected(11));assert.equal(get(field).value,"");
 await type(field,"autre rapport");await click(selected(10));assert.equal(get(field).value,'rapport "page 1"');
 await click("ps-exec-submit");assert.equal(get(field).value,'rapport "page 1"');await click("ps-exec-submit");
 assert.deepEqual(calls,[[marker(10),["rapport","page 1"]],[marker(10),["rapport","page 1"]]]);
 assert.match(get("ps-last-exec-panel").textContent,/Rapport incomplet/);get("sessions-status-incomplete-error-output");
 await click(selected(11));assert.equal(get(field).value,"autre rapport");assert.ok(!find("ps-last-exec-panel"));
});
test("E • rattacher puis arrêter proprement la session choisie après une première annulation sans effet",async t=>{
 let state="detached";const actions=[];
 const {get,find,click}=await manager(t,{persistentSessions:async()=>[record(10,state)],
  attachPersistentSession:async id=>{actions.push(["attach",id]);state="running";},
  stopPersistentSession:async(id,remove)=>{actions.push(["stop",id,remove]);state="stopped";}
 });
 await click("ps-attach-btn");get("ps-detach-btn");assert.ok(!find("ps-attach-btn"));
 await click("ps-stop-btn");assert.equal(get("ps-stop-dialog").open,true);
 await click("ps-stop-dialog-cancel");assert.deepEqual(actions,[["attach",marker(10)]]);
 await click("ps-stop-btn");await click("ps-stop-dialog-confirm");
 assert.deepEqual(actions,[["attach",marker(10)],["stop",marker(10),false]]);
 assert.equal(get("ps-stop-dialog").open,false);assert.ok(!find("ps-stop-btn"));assert.ok(!find("ps-exec-input"));
});
test("E • les activités temporaires sont absentes du mode local et leur filtre ne retient que la ligne choisie en entreprise",async t=>{
 const activity=n=>({operation_id:marker(n),mission_id:marker(n+10),workflow:"aifm-ephemeral-unleash",profile:"example",
  display_status:"RUNNING",raw_state:"running",generation:1,policy_generation:1,isolation:{runtime_class:"example",namespace:"office",cluster_id:"fixture"},
  residual_pods:0,terminal:false,quota_held:true,created_at:1798800000,observed_at:1798800100,expires_at:1800000000,
  data_workspace_slug:"office-"+n,data_workspace_id:marker(n+50),job_name:"office-"+n});
 let reads=0;
 const {get,find,click,patch,el}=await manager(t,{listEphemeralSandboxes:async()=>{reads++;return {enabled:true,items:[activity(1),activity(2)],
   active_count:2,awaiting_approval_count:0,destroyed_count:0,residual_count:0};}},
  {context:admin(),capabilities:flags(false,false)},"/workspaces?tab=sessions&subtab=ephemeral");
 assert.equal(reads,0);assert.ok(!find("ephemeral-workspace-filter-bar"));await patch({capabilities:flags(false,true),refreshSignal:1});
 assert.equal(reads,1);get("ephemeral-workspace-filter-bar");await click("ephemeral-ws-filter-office-2");
 assert.equal(el.querySelectorAll('[data-testid="ephemeral-sandbox-card"]').length,1);await click("ephemeral-sandbox-inspect-btn");
 assert.equal(new URL(window.location.href).searchParams.get("eph_inspect"),secondUuid);
});
test("M338-AIG-E-AIG-010 • le reçu de sauvegarde exigé par le référentiel doit restituer l’empreinte au moins dans un détail consultable",async t=>{
 const receipt=parsePersistentSessionCheckpoint({version:1,checkpoint_id:marker(400),session_id:marker(10),tenant_id:"office",
  created_at_ms:1798800000000,size_bytes:317,sha256:"e".repeat(64)});
 const calls=[];const {el,get,click}=await manager(t,{checkpointPersistentSession:async id=>{calls.push(id);return receipt;}});
 await click("ps-checkpoint-btn");assert.deepEqual(calls,[marker(10)]);
 assert.match(get("ps-last-checkpoint-panel").textContent,/317/);
 await click("ps-inspect-btn");await click("ps-inspection-drawer-tech-details-toggle");
 assert.equal(el.textContent.includes(receipt.sha256),true);
});
