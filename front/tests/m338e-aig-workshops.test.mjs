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
const dom=new JSDOM("<!doctype html><html><body></body></html>",{url:"https://ai-guard.airgap.demo.ovpt.ai/",pretendToBeVisual:true});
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
const yieldOnce=()=>new Promise(resolve=>setImmediate(resolve));
async function flush(fn){await act(async()=>{fn?.();await yieldOnce();await yieldOnce();});}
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
import {parsePersistentWorkspaceRecord,isPersistentWorkspaceExpired} from "../src/persistent-workspaces-model.ts";
const now=Math.floor(Date.now()/1000);
const core=(n,state="RUNNING",generation=1)=>parsePersistentWorkspaceRecord({
 schema_version:"aifm.persistent-workspace.v1",workspace_id:marker(n),installation_id:uuid,tenant_id:secondUuid,
 owner_principal_id:"fixture",owner_display_name:"Office",label:"Atelier "+n,state,generation,runtime_kind:"kubernetes",
 image_digest:"fixture",image_ref:"fixture",volume_name:"Volume "+n,workload_name:"Dossier "+n,
 ui_base_path:"/ui-proxy/workspaces/"+marker(n),resources:{cpu_millicores:750,memory_mib:1024,storage_gib:3,pids_limit:16},
 idle_sleep_secs:600,ttl_secs:86400,storage_bytes_used:0,created_at:now-7200,updated_at:now-500,last_active_at:now-400,expires_at:now+3600});
const row=(n,extra={})=>({...core(n),ui_origin:"https://workspace.invalid",data_workspace_id:marker(n+50),data_workspace_slug:"equipe-"+n,...extra});
const person=()=>({...context(),capabilities:["read_metadata","stop_session"]});
const office=()=>({...admin(),capabilities:["read_metadata","stop_session","manage_memberships"],
 operations:catalogue({resources_read:organization,memberships_manage:["granted","organization","available"]})});
const fleet=(t,load,more={},ctx=person(),extra={})=>mount(t,"views/WorkspacesView",{context:ctx,api:{listPersistentWorkspaces:load,...more},principal,
 routeQuery:{},refreshSignal:0,capabilities:null,onOpenWorkspaceLaunch(){},onOpenWorkspaceDetail(){},onBackToWorkspaces(){},...extra},{path:"/workspaces"});
const sessions=(t,read,more={},props={})=>mount(t,"views/SessionsView",{context:office(),principal,refreshSignal:0,
 capabilities:{catalog:{worker_images:[],ai_providers:[]},features:{aifm_mode2_enabled:true,persistent_sessions_enabled:false}},
 api:{listPersistentWorkspaces:read,resources:async()=>({items:[],next_cursor:null}),workers:async()=>({items:[]}),...more},...props},
 {path:"/workspaces?tab=sessions&subtab=workspaces"});
const pause="workspace-pause-btn",confirm="ws-pause-dialog-confirm";
const notices=t=>{
 const log=[];for(const level of ["success","info","error"])t.mock.method(toast,level,(...args)=>log.push([level,...args]));
 return log;
};
test("E • l’accès Airgap conserve le nom d’espace métier dans la ligne, le clic sur le lien du volet et la demande de synchronisation",async t=>{
 const actions=[],links=[];
 const load=async()=>Object.assign([row(1),row(2)],{can_sync_skills:true,can_start:true});
 const {get,click}=await fleet(t,load,{syncPersistentWorkspaceSkills:async id=>{
  actions.push(["sync",id]);return {workspace_id:id,status:"queued_for_next_start",synced_at:stamp};
 }},office(),{onOpenWorkspaceLaunch:id=>actions.push(["launch",id])});
 await click("workspace-launch-"+secondUuid);await click("workspace-row-inspect-"+secondUuid);
 const link=get("m321-ws-drawer-open-unleash");
 link.addEventListener("click",event=>{event.preventDefault();links.push(new URL(event.currentTarget.href));},{once:true});
 await click("m321-ws-drawer-open-unleash");assert.equal(links.length,1);assert.equal(links[0].hostname,"unleash.airgap.demo.ovpt.ai");
 assert.equal(links[0].searchParams.get("ws"),"equipe-2");assert.equal(links[0].searchParams.get("from"),"ai-guard");
 await click("workspace-inspection-drawer-close");await click("workspace-row-sync-"+secondUuid);
 assert.deepEqual(actions,[["launch",secondUuid],["sync",secondUuid]]);
});
test("E • une mise en veille interrompue garde la commande utilisable puis le reçu PAUSED la retire",async t=>{
 const events=notices(t),calls=[];
 const {get,click,find}=await fleet(t,async()=>[core(1)],{pausePersistentWorkspace:async id=>{
  calls.push(id);if(calls.length===1)throw new Error("interruption");return core(1,"PAUSED",2);
 }});
 await click(pause);await click("ws-pause-dialog-cancel");assert.deepEqual(calls,[]);
 await click(pause);await click(confirm);assert.equal(get(pause).disabled,false);assert.equal(events.at(-1)[0],"error");
 await click(pause);await click(confirm);assert.equal(events.at(-1)[0],"success");assert.ok(!find(pause));
 assert.deepEqual(calls,[uuid,uuid]);assert.equal(get("ws-pause-dialog").open,false);
});
test("E • l’onglet des ateliers lie l’ouverture à la bonne URL et la relecture d’une mise en veille à la bonne ligne",async t=>{
 let n=0,state="RUNNING";const actions=[];
 const {get,click,find}=await sessions(t,async()=>{n++;return [row(1),row(2,{state})];},{pausePersistentWorkspace:async id=>{
  actions.push(id);state="PAUSED";return row(2,{state,generation:2});
 }});
 await click("pw-pause-"+secondUuid);await click("pw-pause-dialog-confirm");
 assert.deepEqual(actions,[secondUuid]);assert.equal(n,2);assert.ok(!find("pw-pause-"+secondUuid));get("pw-pause-"+uuid);
 await click("pw-open-ui-"+secondUuid);assert.equal(window.location.pathname,"/workspaces/"+secondUuid+"/launch");
});
test("E • l’installation locale masque le filtre des espaces persistants, le mode entreprise affiche leur nom et filtre la bonne ligne",async t=>{
 const source=async()=>[row(1),row(2)];
 const {el,get,find,click,patch}=await sessions(t,source,{},{
  capabilities:{catalog:{worker_images:[],ai_providers:[]},deployment_mode:"local_compose",features:{aifm_mode2_enabled:false,persistent_sessions_enabled:false}}});
 assert.ok(!find("pw-data-workspace-filter-bar"));get("persistent-unleash-workspaces-disabled");
 await patch({capabilities:{catalog:{worker_images:[],ai_providers:[]},deployment_mode:"enterprise",features:{aifm_mode2_enabled:true}},refreshSignal:1});
 const filter=get("pw-data-workspace-filter-bar");assert.match(filter.textContent,/Equipe 1/i);assert.ok(!filter.textContent.includes(marker(51)));
 await click("pw-ws-filter-equipe-2");get("pw-row-"+secondUuid);assert.ok(!find("pw-row-"+uuid));assert.equal(new URL(window.location.href).searchParams.get("ws"),marker(52));
 await click("pw-ws-filter-all");get("pw-row-"+uuid);get("pw-row-"+secondUuid);
});
test("E • réinitialiser une ancienne référence de filtre pendant une relecture revient aux deux lignes sans perdre la langue",async t=>{
 const hold=deferred();let count=0;
 const {el,get,find,click,patch,back}=await sessions(t,async()=>++count===1?[row(1),row(2)]:hold.promise);
 await patch({refreshSignal:1});
 await back("/workspaces?tab=sessions&subtab=workspaces&ws="+marker(500)+"&lang=fr");
 get("pw-ws-filter-empty");await click("pw-ws-filter-reset-btn");
 assert.equal(new URL(window.location.href).searchParams.get("lang"),"fr");assert.equal(new URL(window.location.href).searchParams.has("ws"),false);
 get("pw-row-"+uuid);get("pw-row-"+secondUuid);await flush(()=>hold.resolve([row(2)]));assert.ok(!find("pw-row-"+uuid));
});
test("M338-AIG-E-AIG-008 • une réponse RUNNING conservée ne doit pas confirmer la veille sur la fiche personnelle",async t=>{
 const events=notices(t);let n=0;
 const {get,click}=await fleet(t,async()=>[core(1)],{pausePersistentWorkspace:async id=>{n++;return core(1,"RUNNING",2);}});
 await click(pause);await click(confirm);assert.equal(n,1);assert.equal(get(pause).disabled,false);
 assert.equal(events.some(([kind])=>kind==="success"),false);
});
test("M338-AIG-E-AIG-009 • un atelier expiré ne doit pas rester ouvrable depuis le sous-onglet des sessions",async t=>{
 const expired=row(1,{expires_at:now-1});assert.equal(isPersistentWorkspaceExpired(expired),true);
 const {get,find,click}=await sessions(t,async()=>[expired,row(2)]);
 assert.equal(get("pw-open-ui-"+secondUuid).disabled,false);
 const trigger=find("pw-open-ui-"+uuid);
 if(trigger&&!trigger.disabled)await click("pw-open-ui-"+uuid);
 assert.equal(window.location.pathname,"/workspaces");
});
