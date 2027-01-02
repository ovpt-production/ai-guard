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
const dom=new JSDOM("<!doctype html><html><body></body></html>",{url:"https://ai-guard.cloud.demo.ovpt.ai/",pretendToBeVisual:true});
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
const localRow=(n,app="ai-guard")=>({id:marker(n),title:"Rapport "+n,kind:"approval",target_path:"/approvals",created_at:stamp,priority:"normal",workspace:"office",app});
const queue=(n,session_label)=>({attempt_id:marker(50+n),session_label,destination:"list"+n+".invalid:443",protocol:"https",reason:"review",observed_at:stamp});
const tab=name=>"m321-approvals-tab-"+name;
const checkbox=n=>"approvals-input-checkbox-item-"+marker(50+n);
const choices=[queue(1,"Nord"),queue(2,"Sud")];
const decision=r=>({version:1,batch_id:marker(550),decision:r.decision,decided_at:stamp,
 succeeded:r.ids.map(id=>({id,decision:r.decision,audit_event_id:marker(601),audit_hash:"a".repeat(64)})),
 failed:[],batch_audit_event_id:marker(602),batch_audit_hash:"b".repeat(64)});
async function approvals(t){
 const route=[],sent=[],resolved=[];let items=[localRow(1),localRow(2),localRow(3,"hector")];
 const api={pendingApprovals:async()=>({items:[],malformed_count:0}),egressAttempts:async()=>({items:choices}),
  suiteApprovalsFeed:async()=>({items,sources:[{app:"ai-guard",status:"ok",total_pending:items.length}],total_pending:items.length}),
  approvalsBatchDecide:async r=>{sent.push([r.ids[0],r.decision]);items=items.filter(x=>x.id!==r.ids[0]);return decision(r);}};
 const ui=await mount(t,"views/ApprovalsView",{api,context:{...admin(),operations:catalogue({egress_attempts_read:organization})},
  refreshSignal:0,onNavigate:x=>route.push(x),onSuiteResolved:(reason,id)=>resolved.push([reason,id])},{path:"/approvals"});
 return {...ui,route,sent,resolved};
}
test("E • depuis une file locale vide, ouvrir le détail des demandes, sélectionner et effacer deux lectures sans envoi",async t=>{
 const {route,sent,get,find,click,type}=await approvals(t);
 await click("approvals-empty-egress-btn");assert.deepEqual(route,["egress"]);
 await click(tab("egress"));assert.equal(get(tab("egress")).getAttribute("aria-selected"),"true");
 assert.equal(new URL(window.location.href).searchParams.get("tab"),"egress");
 await click(checkbox(1));assert.equal(get(checkbox(1)).checked,true);assert.equal(get(checkbox(2)).checked,false);
 await click(checkbox(2));assert.match(get("approvals-badge-selected-count").textContent,/2/);
 await click("approvals-btn-clear-selection");assert.equal(get(checkbox(1)).checked,false);assert.equal(get(checkbox(2)).checked,false);
 assert.ok(!find("m321-approvals-batch-bar"));await type("m321-approvals-search","Sud");assert.ok(!find(checkbox(1)));get(checkbox(2));
 assert.deepEqual(sent,[]);
});
test("E • le clic sur le lien Hector conserve sa destination et la référence de demande après traitement des seuls dossiers locaux",async t=>{
 const {get,click,sent,resolved}=await approvals(t);await click(tab("suite"));
 await click("m321-suite-reject-next-"+marker(1));await click("m321-suite-approve-next-"+marker(2));
 assert.deepEqual(sent,[[marker(1),"reject"],[marker(2),"approve"]]);
 assert.deepEqual(resolved,[["suite_approval_decided",marker(1)],["suite_approval_decided",marker(2)]]);
 const key="approvals-link-suite-open-in-app-item-0",visited=[];
 get(key).addEventListener("click",ev=>{ev.preventDefault();visited.push(new URL(ev.currentTarget.href));},{once:true});
 await click(key);assert.equal(visited.length,1);const url=visited[0];
 assert.equal(url.hostname,"hector.cloud.demo.ovpt.ai");assert.equal(url.searchParams.get("ws"),"office");assert.equal(url.searchParams.get("inspect"),marker(3));
 assert.equal(url.searchParams.get("from"),"ai-guard");assert.equal(sent.length,2);
});
test("M338-AIG-E-AIG-012 • le retour navigateur vers la file critique doit appliquer la nouvelle adresse de l’onglet sans remonter le tableau",async t=>{
 const {get,click,back}=await approvals(t);assert.equal(get(tab("critical")).getAttribute("aria-selected"),"true");
 await click(tab("suite"));assert.equal(get(tab("suite")).getAttribute("aria-selected"),"true");
 await back("/approvals?tab=critical");assert.equal(new URL(window.location.href).searchParams.get("tab"),"critical");
 assert.equal(get(tab("critical")).getAttribute("aria-selected"),"true");
});
