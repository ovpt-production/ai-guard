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
const active="m321-ws-filter-active",other="m321-ws-filter-other",all="m321-ws-filter-all",
 select="m321-ws-select-"+uuid,launch="workspace-launch-"+uuid,bulk="m321-ws-bulk-pause",
 pauseRow="workspace-row-pause-"+uuid,confirm="ws-pause-dialog-confirm",badge="workspaces-badge-item-2-"+uuid;
const fixed=(t,instant)=>{
 let time=instant;
 t.mock.method(Date,"now",()=>time);
 return ms=>{time+=ms;};
};
test("F • l’affichage du volume consommé restitue les petites unités et la capacité en français puis en anglais",async t=>{
 const {get,lang}=await fleet(t,async()=>[1,4096,1048576].map((n,i)=>row(i+1,{storage_mib:256,storage_bytes_used:n})),{},office());
 const used=()=>[1,2,3].map(i=>get("workspace-launch-"+marker(i)).closest("tr").querySelectorAll('td')[2].textContent.trim());
 assert.deepEqual(used(),["1 o / 256 Mio","4,0 Kio / 256 Mio","1 Mio / 256 Mio"]);
 await lang("en");assert.deepEqual(used(),["1 B / 256 MiB","4.0 KiB / 256 MiB","1 MiB / 256 MiB"]);
});
test("F • une échéance atteinte avant lecture est exclue des actifs et des demandes groupées de synchronisation",async t=>{
 fixed(t,now*1000);const sent=[];
 const {get,find,click}=await fleet(t,async()=>Object.assign([row(1,{expires_at:now}),row(2)],{can_sync_skills:true}),
 {syncPersistentWorkspaceSkills:async id=>{sent.push(id);return {workspace_id:id,status:"queued_for_next_start"};}},office());
 assert.equal(get(launch).disabled,true);assert.match(get(badge).textContent,/Expiré/);assert.match(get(active).textContent,/Actifs \(1\)/);
 if(find(select)&&!get(select).disabled)await click(select);
 await click("m321-ws-select-"+secondUuid);await click("m321-ws-bulk-sync");assert.deepEqual(sent,[secondUuid]);
 await click(active);assert.equal(Boolean(find(launch)),false);
});
test("M338-AIG-F-AIG-024 • l’échéance franchie sur une page déjà chargée doit retirer la ligne expirée du filtre actif",async t=>{
 const advance=fixed(t,now*1000);const expiring=row(1,{expires_at:now+30});
 const {get,find,click,lang}=await fleet(t,async()=>[expiring,row(2)],{},office());
 await click(active);assert.equal(get(launch).disabled,false);assert.match(get(active).textContent,/Actifs \(2\)/);
 advance(30000);assert.equal(isPersistentWorkspaceExpired(expiring),true);
 await lang("en");const snapshot={active:get(active).textContent,stillListed:!!find(launch)};
 await click(all);assert.equal(get(launch).disabled,true);assert.match(get(badge).textContent,/Expired/);
 await click(other);assert.equal(get(launch).disabled,true);
 assert.deepEqual(snapshot,{active:"Active (1)",stillListed:false});
});
async function batch(t,onPause){
 const messages=[],requests=[],reads=[];
 for(const level of ["success","info","error","warning"])t.mock.method(toast,level,(...value)=>messages.push([level,...value]));
 let state=core(1);
 const ui=await fleet(t,async()=>{reads.push(state.state);return [state];},{
  pausePersistentWorkspace:async(id,reason)=>{
   requests.push([id,reason]);state=await onPause(requests.length);return state;
  }
 },office());
 await ui.click(select);
 return {...ui,messages,requests,reads};
}
test("F • une mise en veille groupée confirmée actualise la liste et retire la ligne traitée de la sélection",async t=>{
 const {get,find,click,messages,requests,reads}=await batch(t,async()=>core(1,"PAUSED",2));
 await click(bulk);assert.deepEqual(requests,[[uuid,"bulk_pause"]]);assert.deepEqual(reads,["RUNNING","PAUSED"]);
 assert.match(messages.at(-1)[1],/1 réussi/);assert.equal(get(select).checked,false);assert.equal(!!find(pauseRow),false);
});
test("M338-AIG-F-AIG-025 • une ligne encore en marche après le reçu et la relecture du lot ne doit pas compter comme veille réussie",async t=>{
 const {get,click,messages,requests,reads}=await batch(t,async()=>core(1,"RUNNING",2));
 await click(bulk);assert.deepEqual(requests,[[uuid,"bulk_pause"]]);assert.deepEqual(reads,["RUNNING","RUNNING"]);
 assert.equal(get(pauseRow).disabled,false);
 assert.deepEqual({marked:messages.some(([level,title])=>level==="success"&&/1 réussi/.test(title)),selected:get(select).checked},
  {marked:false,selected:true});
});
test("M338-AIG-F-AIG-026 • une demande de lot en cours et la commande de ligne ne doivent pas mettre le même atelier en veille deux fois",async t=>{
 const pending=deferred();const {get,find,click,requests}=await batch(t,async n=>n===1?pending.promise:core(1,"PAUSED",2));
 await click(bulk);assert.deepEqual(requests,[[uuid,"bulk_pause"]]);
 if(find(pauseRow)&&!get(pauseRow).disabled){await click(pauseRow);if(find(confirm)&&!get(confirm).disabled)await click(confirm);}
 await flush(()=>pending.resolve(core(1,"PAUSED",2)));
 assert.deepEqual(requests,[[uuid,"bulk_pause"]]);
});
