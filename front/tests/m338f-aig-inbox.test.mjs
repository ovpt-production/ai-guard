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
const localRow=(n,app="ai-guard")=>({id:marker(n),title:"Rapport "+n,kind:"approval",target_path:"/approvals",created_at:stamp,priority:"normal",workspace:"office",app});
const queue=(n,session_label)=>({attempt_id:marker(50+n),session_label,destination:"list"+n+".invalid:443",protocol:"https",reason:"review",observed_at:stamp});
const tab=name=>"m321-approvals-tab-"+name;
const checkbox=n=>"approvals-input-checkbox-item-"+marker(50+n);
const person=()=>({...admin(),operations:catalogue({egress_attempts_read:organization})});
const feed=items=>({items,total_pending:items.length,sources:[{app:"ai-guard",status:"ok",total_pending:items.length}]});
const list=items=>({items,malformed_count:0});
const localApproval=n=>({approval_id:marker(60+n),evaluation_id:marker(80+n),action_label:"Document "+n,
 action_summary:"Relecture "+n,requester_display_name:"Office",target_scope_label:"office",reason_code:"review",
 reason_message:"Relecture",policy_version:"1",status:"pending",requested_at:stamp,expires_at:null,can_decide:true});
const search="m321-approvals-search",suiteError="approvals-suite-error-alert",blank="approvals-empty-suite-empty";
async function inbox(t,{which="suite",read=async()=>feed([localRow(1)]),activity=async()=>list([queue(1,"Nord")]),pending=async()=>list([localApproval(1)])}={}){
 const api={pendingApprovals:pending,egressAttempts:activity,suiteApprovalsFeed:read};
 return mount(t,"views/ApprovalsView",{api,context:person(),refreshSignal:0},{path:"/approvals?tab="+which});
}
test("F • la file de la suite court-circuite une erreur ancienne et ne présente la file vide qu’après lecture",async t=>{
 let n=0;const slow=deferred();
 const {get,find,click,patch}=await inbox(t,{read:async()=>{
  ++n;if(n===1)return slow.promise;if(n===2)throw new Error("interruption");return feed([]);
 }});
 await patch({refreshSignal:1});get(suiteError);assert.ok(!find(blank));
 await click("approvals-btn-suite-retry");get(blank);assert.ok(!find(suiteError));
 await flush(()=>slow.reject(new Error("ancienne panne")));assert.ok(!find(suiteError));get(blank);assert.equal(n,3);
});
test("F • les termes de recherche alternent entre le titre, le rédacteur et le nom de dossier de la suite",async t=>{
 const key=n=>"m321-suite-inbox-item-"+marker(n);
 const {get,find,type,lang}=await inbox(t,{read:async()=>feed([{...localRow(1),actor:"Valérie"},{...localRow(2),workspace:"Strasbourg"}])});
 await type(search,"VALÉRIE");get(key(1));assert.ok(!find(key(2)));
 await type(search,"Rapport 2");get(key(2));assert.ok(!find(key(1)));
 await type(search,"Strasbourg");await lang("en");get(key(2));assert.equal(get(search).value,"Strasbourg");
 await type(search,"");get(key(1));get(key(2));
});
test("F • la sélection critique survit à la même liste puis disparaît quand le dossier est traité",async t=>{
 let done=false;
 const {get,find,click,patch}=await inbox(t,{which:"critical",pending:async()=>list([{...localApproval(1),status:done?"approved":"pending",can_decide:!done}])});
 const key="m321-approval-select-checkbox";
 await click(key);assert.equal(get(key).checked,true);await patch({refreshSignal:1});assert.equal(get(key).checked,true);
 done=true;await patch({refreshSignal:2});assert.ok(!find("m321-approvals-batch-bar"));get("approval-history-inspect-btn");
});
test("M338-AIG-F-AIG-013 • une recherche sans résultat doit se distinguer de l’absence de tout dossier dans la suite",async t=>{
 let populated=false;
 const {get,find,patch,type}=await inbox(t,{read:async()=>feed(populated?[localRow(1)]:[])});
 const empty=get(blank).textContent;populated=true;await patch({refreshSignal:1});assert.ok(!find(blank));
 await type(search,"hors liste");assert.match(get(tab("suite")).textContent,/1/);
 assert.notEqual(find(blank)?.textContent,empty);
});
test("M338-AIG-F-AIG-014 • actualiser la liste critique ne doit pas décocher une ligne inchangée de l’autre liste",async t=>{
 const {get,find,click,patch}=await inbox(t,{which:"egress"});const key=checkbox(1);
 await click(key);assert.equal(get(key).checked,true);get("m321-approvals-batch-bar");await patch({refreshSignal:1});
 assert.match(get("m321-egress-request-card").textContent,/Nord/);assert.equal(get(key).checked,true);
});
test("M338-AIG-F-AIG-015 • l’ancienne réponse d’activité doit être ignorée au même titre que les réponses tardives de la suite",async t=>{
 const old=deferred();let count=0;
 const {get,find,patch}=await inbox(t,{which:"egress",activity:async()=>++count===1?old.promise:list([queue(2,"Sud")])});
 await patch({refreshSignal:1});get(checkbox(2));assert.ok(!find(checkbox(1)));
 await flush(()=>old.resolve(list([queue(1,"Nord")])));assert.equal(count,2);assert.ok(find(checkbox(2)));
});
test("M338-AIG-F-AIG-016 • une première lecture d’activité interrompue ne doit pas être présentée comme une liste vide confirmée",async t=>{
 const {get,find}=await inbox(t,{which:"egress",activity:async()=>{throw new Error("interruption");}});
 const content=get("m321-approvals-egress-panel");
 assert.ok(!find("approvals-empty-tab-egress")||content.querySelector('[role="alert"]'),"message de liste vide sans avertissement après le rejet");
});
