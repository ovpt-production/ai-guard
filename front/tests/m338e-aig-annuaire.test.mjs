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
import {membership,membershipPage,membershipReceipt} from "./admin-fixtures.mjs";
import {HumanApiError} from "../src/human-api.ts";
// Only an in-memory editor fixture, with no identity service or persistent data.
const ctx={...admin(),capabilities:["read_metadata","read_tenant_metadata","manage_memberships"],
 operations:catalogue({memberships_read:organization,memberships_manage:["granted","organization","available"]})};
const rec=(revision="3",extra={})=>membership({membership_id:marker(60),display_name:"Bureau Nord",
 active:false,revision,capabilities:["read_metadata","read_tenant_metadata"],...extra});
const edit="users-edit-btn",active="users-switch-active",cancel="users-btn-cancel",save="users-btn-save-changes",dialog="users-dialog-edit-membership";
async function directory(t,{read=()=>rec(),submit=()=>({}),settings={}}={}){
 const changes=[],reads=[],actions=[];
 const api={memberships:async()=>{reads.push(true);return membershipPage(ctx.id,{items:[await read(reads.length)]});},
 changeMembership:async(id,body)=>{changes.push([id,body.expected_revision,body.active]);return submit(body,changes.length);}};
 const ui=await mount(t,"views/UsersView",{api,context:ctx,refreshSignal:0,onContextChanged:()=>actions.push("refresh"),
 onNavigate:x=>actions.push(x),...settings},{path:"/users"});
 return {...ui,reads,changes,actions};
}
test("E • déplier les libellés, vérifier leur traduction puis abandonner les changements de profil du brouillon",async t=>{
 const {el,get,find,click,type,lang,changes}=await directory(t);
 await type("users-search-input","Nord");const disclosure="users-disclosure-item-"+marker(60),container="users-caps-details";
 assert.equal(get(container).open,false);await click(disclosure);assert.equal(get(container).open,true);
 assert.equal(get("users-caps-list").children.length,2);const text=get("users-caps-list").textContent;
 await click(disclosure);assert.equal(get(container).open,false);await lang("en");assert.notEqual(get("users-caps-list").textContent,text);
 await click(edit);assert.equal(get(dialog).open,true);assert.equal(get(save).disabled,true);
 const checked=()=>[...get(dialog).querySelectorAll('input[type="checkbox"][data-testid^="users-input-checkbox"]')].filter(n=>n.checked);
 assert.equal(checked().length,2);await click("m321-role-profile-business_user");assert.equal(checked().length,1);
 const remaining=checked()[0];assert.equal(remaining.disabled,false);
 await flush(()=>remaining.click());assert.equal(checked().length,0);
 await click(cancel);assert.equal(get(dialog).open,false);assert.deepEqual(changes,[]);
 await click(edit);assert.equal(checked().length,2);assert.equal(get(active).getAttribute("aria-checked"),"false");
});
test("E • réviser une fiche après conflit, revenir à la valeur de la liste puis conserver le brouillon sur la version suivante",async t=>{
 const {get,find,click,changes,actions,reads}=await directory(t,{read:n=>rec(String(n+2)),
  submit:(body,i)=>{if(i<=2)throw new HumanApiError(409,"conflict","révision actualisée");return membershipReceipt(body.operation_id,marker(60));}});
 await click(edit);await click(active);assert.equal(get(active).getAttribute("aria-checked"),"true");assert.equal(get(save).disabled,false);
 await click(save);assert.equal(get(save).disabled,true);assert.match(get("users-conflict-reset-draft").textContent,/4/);
 await click("users-conflict-reset-draft");assert.equal(get(active).getAttribute("aria-checked"),"false");assert.equal(get(save).disabled,true);
 await click(active);await click(save);assert.match(get("users-conflict-rebase-draft").textContent,/5/);
 await click("users-conflict-rebase-draft");assert.equal(get(active).getAttribute("aria-checked"),"true");assert.equal(get(save).disabled,false);
 await click(save);assert.equal(get(dialog).open,false);assert.equal(reads.length,3);
 assert.deepEqual(changes,["3","4","5"].map(rev=>[marker(60),rev,true]));
 get("users-context-refresh-notice");await click("m321-users-open-journal-btn");assert.deepEqual(actions,["refresh","journal"]);
});
test("E • une sauvegarde interrompue garde un avis d’incertitude jusqu’à la lecture réussie, puis sa fermeture n’émet aucun nouvel envoi",async t=>{
 const {ui,get,find,click,changes,reads}=await directory(t,{
  read:n=>{if(n===2)throw new Error("relecture indisponible");return n===1?rec():rec("4");},
  submit:()=>{throw new Error("sauvegarde interrompue");}});
 await click(edit);await click(active);await click(save);get("users-edit-uncertain-notice");await click(cancel);
 get("users-uncertain-banner");assert.ok(!find("users-uncertain-dismiss-btn"));get("users-btn-retry");
 await click("users-uncertain-reload-btn");assert.equal(reads.length,3);assert.ok(!find("users-btn-retry"));
 get("users-uncertain-reconcile-status");await click("users-uncertain-dismiss-btn");assert.ok(!find("users-uncertain-banner"));
 assert.deepEqual(changes,[[marker(60),"3",true]]);
});
test("E • une récupération à révision identique maintient l’avis et la prochaine relecture réconcilie la modification",async t=>{
 const {get,find,click,changes}=await directory(t,{read:n=>n===3?rec("4",{active:true}):rec(),submit:()=>{throw new Error("interruption");}});
 await click(edit);await click(active);await click(save);await click(cancel);
 get("users-uncertain-reconcile-status");assert.ok(!find("users-uncertain-dismiss-btn"));await click("users-uncertain-reload-btn");
 assert.ok(!find("users-uncertain-banner"));assert.equal(changes.length,1);
 await click(edit);assert.equal(get(active).getAttribute("aria-checked"),"true");
});
test("M338-AIG-E-AIG-011 • changer la langue ne doit pas refermer le détail de la ligne qu’on consulte",async t=>{
 const {el,get,click,lang,reads}=await directory(t);
 const target="users-disclosure-item-"+marker(60),state="users-caps-details";
 await click(target);assert.equal(get(state).open,true);const old=get("users-caps-list").textContent;
 await lang("en");assert.notEqual(old,get("users-caps-list").textContent);
 assert.equal(get(state).open,true,"détail refermé après "+reads.length+" lectures de la même ligne");
});
