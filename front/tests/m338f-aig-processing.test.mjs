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
const request=(id,session,revision=7n)=>({operation_id:id,launch_target_id:session,expected_target_revision:revision,expires_at:"2099-01-01T10:00:00Z"});
const preparation=r=>({version:1,operation_id:r.operation_id,launch_target_id:r.launch_target_id,target_revision:r.expected_target_revision,
 expires_at:r.expires_at,preparation_id:marker(51),input_hash:"a".repeat(64),audit_hash:"b".repeat(64),audit_seq:100,replayed:false});
const accepted=r=>({version:1,operation_id:r.operation_id,preparation_operation_id:r.preparation_operation_id,
 preparation_id:marker(51),launch_target_id:r.launch_target_id,target_revision:r.expected_target_revision,
 launch_id:marker(52),session_id:marker(62),status:"accepted",audit_hash:"c".repeat(64),audit_seq:101,replayed:false});
const current=marker(58),former=marker(61);
async function view(t){
 const previous=deferred(),writes=[],prepared=[],events=[];
 const api={resources:async()=>({items:[],next_cursor:null}),listPersistentWorkspaces:async()=>[],workers:async()=>({items:[]}),
 sessionTargets:async()=>({items:[current,former].map((id,i)=>({display_name:["Dossier actuel","Ancien dossier"][i],launch_target_id:id,revision:"7"}))}),
 sessionPreparation:async id=>{events.push(id);return previous.promise;},
 sessionPrepare:async r=>{prepared.push(r.launch_target_id);return preparation(r);},
 sessionLaunch:async r=>{writes.push(r.launch_target_id);return accepted(r);}};
 const grant=["granted","own_and_shared","available"];
 const u=await mount(t,"views/SessionsView",{api,context:{...context(),operations:catalogue({resources_read:grant,session_launch_prepare:grant,session_launch:grant})},
  principal,capabilities:null,refreshSignal:0},{path:"/workspaces?tab=sessions"});
 await u.click("session-target-combobox");await u.click("session-target-combobox-option-"+current);
 await u.click("session-advanced-toggle");await u.type("session-resume-op-input",marker(62));
 const resume=()=>u.click("session-resume-prep-btn");
 const complete=()=>flush(()=>previous.resolve(preparation(request(marker(62),former))));
 return {...u,events,prepared,writes,resume,complete};
}
test("F • le démarrage rapide devenu prioritaire n’est plus remplacé par le résultat de reprise antérieur",async t=>{
 const {click,find,writes,prepared,resume,complete,events}=await view(t);
 await resume();assert.deepEqual(events,[marker(62)]);await click("m321-session-fast-launch-btn");
 assert.deepEqual(writes,[current]);await complete();
 assert.ok(!find("session-launch-btn"));assert.deepEqual(prepared,[current]);
});
test("F • la confirmation normale sans reprise utilise bien la nouvelle référence",async t=>{
 const {click,writes,prepared}=await view(t);
 await click("session-prepare-btn");assert.deepEqual(prepared,[current]);
 await click("session-launch-btn");assert.deepEqual(writes,[current]);
});
test("M338-AIG-F-AIG-021 • la confirmation en deux temps ne doit pas viser une ancienne préparation revenue après la nouvelle",async t=>{
 const {get,click,writes,prepared,resume,complete,events}=await view(t);
 await resume();assert.deepEqual(events,[marker(62)]);
 if(get("session-prepare-btn").disabled){await complete();assert.equal(prepared.length,0);return;}
 await click("session-prepare-btn");assert.deepEqual(prepared,[current]);get("session-launch-btn");
 await complete();await click("session-launch-btn");assert.deepEqual(writes,[current]);
});
const images=(...names)=>({catalog:{ai_providers:[],worker_images:names.map(label=>({label,image:"example.invalid/"+label+":1",source:"configured"}))}});
const receipt=(body,id=marker(11))=>({state:"running",session_id:id,image_ref:body.image_ref,hardening:body.hardening});
const main="ps-wizard-step-1",view2="ps-wizard-step-2",done="ps-wizard-step-3",quick="m321-ps-wizard-quick-launch",img="ps-wizard-image-combobox";
async function editor(t,respond=async r=>receipt(r)){
 const submissions=[],notices=[];
 const api={createPersistentSession:async body=>{submissions.push(body);return respond(body,submissions.length);}};
 const ui=await mount(t,"components/PersistentSessionWizardModal",{api,capabilities:images("alpha","beta"),open:true,
  onLaunched:x=>notices.push(x.session_id),onClose(){}});
 return {...ui,submissions,notices};
}
test("F • l’ajout d’une image préserve le brouillon, son retrait avant validation ramène au choix disponible",async t=>{
 const {get,find,click,patch,submissions}=await editor(t);
 await click("ps-wizard-next-btn");get(view2);
 await patch({capabilities:images("beta","alpha","gamma")});get(view2);
 await patch({capabilities:images("gamma")});get(main);assert.match(get(img).textContent,/gamma/);assert.equal(submissions.length,0);
});
test("F • en cas de panne rapide l’erreur reçoit le focus, la nouvelle tentative aboutit sans deuxième commande en vol",async t=>{
 const next=deferred();const {get,click,find,submissions,notices}=await editor(t,async(body,n)=>{
  if(n===1)throw new Error("Indisponible");return next.promise;
 });
 await click(quick);const alert=get("ps-wizard-inline-error");assert.equal(document.activeElement===alert,true);
 await click(quick);assert.equal(get(quick).disabled,true);
 await flush(()=>get(quick).click());assert.equal(submissions.length,2);
 await flush(()=>next.resolve(receipt(submissions[1])));get(done);assert.ok(!find("ps-wizard-inline-error"));assert.deepEqual(notices,[marker(11)]);
});
test("M338-AIG-F-AIG-022 • une image retirée du catalogue après validation ne doit pas faire disparaître le reçu de création",async t=>{
 const {get,find,click,patch,submissions,notices}=await editor(t);
 await click(quick);assert.match(get(done).textContent,/alpha/);
 await patch({capabilities:images("alpha","gamma")});get(done);
 await patch({capabilities:images("gamma")});
 assert.equal(submissions.length,1);assert.deepEqual(notices,[marker(11)]);assert.ok(find(done)?.textContent.includes("alpha"));
});
test("M338-AIG-F-AIG-023 • une ancienne réponse de création ne doit pas valider une instance de l’assistant rouverte sur une autre cible",async t=>{
 const gate=deferred();const {get,find,click,patch,submissions}=await editor(t,async()=>gate.promise);
 await click(quick);assert.equal(get(quick).disabled,true);
 await patch({open:false});await patch({open:true,capabilities:images("beta")});
 assert.match(get(img).textContent,/beta/);await flush(()=>gate.resolve(receipt(submissions[0])));
 assert.deepEqual({oldReceipt:!!find(done),initial:!!find(main)},{oldReceipt:false,initial:true});
});
