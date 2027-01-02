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
const kpi={denied_attempts:8,direct_drops:5,active_policies:3,revoking_policies:1,pending_reviews:4,
 active_grants:6,allowed_attempts:7,evaluated_at:stamp};
const cards=(t,props)=>mount(t,"components/egress/EgressCoveragePanel",{summary:kpi,...props},{name:"EgressSummaryKpiStrip"});
test("E • les quatre indicateurs d’activité ouvrent leur liste respective, y compris le raccourci de statut actif",async t=>{
 const nav=[];
 const {get,click,patch,lang}=await cards(t,{onJumpTab:id=>nav.push(id),onJumpActiveGrants:()=>nav.push("active")});
 const all=[["active-policies",3,"policies"],["pending-reviews",4,"pending"],["active-grants",6,"active"],["denied-drops",13,"denied"]];
 for(const [suffix,number,target]of all){
  const id="egress-kpi-"+suffix;assert.equal(get(id).tagName,"BUTTON");assert.ok(get(id).textContent.includes(String(number)));
  await click(id);assert.equal(nav.at(-1),target);
 }
 await patch({availableTabs:["grants"],onJumpActiveGrants:undefined});await lang("en");
 assert.equal(get("egress-kpi-denied-drops").tagName,"DIV");await click("egress-kpi-active-grants");assert.equal(nav.at(-1),"grants");
 await patch({summary:{...kpi,pending_reviews:0,active_policies:0,active_grants:0,allowed_attempts:0,revoking_policies:0,denied_attempts:0,direct_drops:0}});
 assert.match(get("egress-kpi-pending-reviews").textContent,/0/);
});
const steps=[{id:uuid,label:"Atelier Nord"},{id:secondUuid,label:"Atelier Sud"}];
const key=name=>"egress-sim-"+name,submit=key("submit-btn"),host=key("host-input"),port=key("port-input"),selection=key("session-select");
const preview=req=>({version:1,evaluated_at:stamp,...req,verdict:"review",reason_code:"review",mutated:false,read_receipt:{request_id:uuid,audit_event_id:secondUuid,received_at:stamp}});
async function form(t,{read,props={},path="/egress"}={}){
 const changes=[],reads=[],effects=[];
 const api={egressSimulate:async(req,signal)=>{reads.push(req);return read?await read(req,signal,reads.length):preview(req);}};
 const ui=await mount(t,"components/egress/EgressSimulatorCard",{api,sessions:steps,sessionsStatus:"ready",result:null,
  onResult:r=>changes.push(r),onRetrySessions:()=>effects.push("retry"),onLoadMoreSessions:()=>effects.push("more"),...props},{path});
 return {...ui,changes,reads,effects};
}
test("E • le formulaire conserve les champs après interruption et transmet la cible ajustée au nouvel aperçu synthétique",async t=>{
 const {el,get,find,click,type,patch,changes,reads}=await form(t,{read:async(req,signal,n)=>{
  if(n===1)throw new Error("demande interrompue");return preview(req);
 }});
 assert.equal(get(submit).form===get(key("form")),true);
 await type(host,"");await type(port,"");await click(submit);get(key("host-error"));get(key("port-error"));assert.equal(reads.length,0);
 await type(host,"report.example.org");await type(port,"8080");await type(key("protocol-select"),"http");await type(selection,secondUuid);
 await click(submit);get(key("submit-error"));assert.equal(get(selection).value,secondUuid);assert.equal(get(port).value,"8080");
 assert.equal(get(host).value,"report.example.org");assert.equal(get(key("protocol-select")).value,"http");
 await click(submit);assert.deepEqual(reads,[0,1].map(()=>({host:"report.example.org",port:8080,session_id:secondUuid,protocol:"http"})));
 const result=changes.at(-1);assert.equal(result.mutated,false);await patch({result});
 assert.match(get(key("evaluated-scope")).textContent,/Atelier Sud/);assert.ok(!find(key("submit-error")));
 const q=new URL(window.location.href).searchParams;
 assert.deepEqual([q.get("sim_host"),q.get("sim_port"),q.get("sim_session")],["report.example.org","8080",secondUuid]);
});
test("E • la liste partielle demande la suite puis propose deux reprises distinctes avant de retrouver la session attendue",async t=>{
 const {get,click,patch,effects}=await form(t,{props:{sessions:[steps[0]],sessionsHasMore:true,sessionsStatus:"partial"}});
 await click(key("load-more-sessions"));assert.deepEqual(effects,["more"]);
 await patch({sessionsStatus:"error",sessionsError:"lecture interrompue"});await click(key("retry-sessions"));
 await patch({sessionsStatus:"stale",sessionsLoadedAt:stamp});get("relative-time-disclosure");await click(key("retry-sessions"));
 await patch({sessionsStatus:"ready",sessionsHasMore:false,sessions:steps});assert.deepEqual(effects,["more","retry","retry"]);
 assert.ok([...get(selection).options].some(o=>o.value===secondUuid&&o.textContent.includes("Sud")));
});
test("E • lorsqu’une sélection disparaît, le retour volontaire à la portée générale doit vider la référence",async t=>{
 const {get,find,click,patch,reads}=await form(t,{path:"/egress?sim_host=report.example.org&sim_session="+uuid});
 assert.equal(get(selection).value,uuid);await patch({sessions:[steps[1]]});get(key("session-stale"));
 assert.equal(get(submit).disabled,true);await click(key("select-org-scope-btn"));assert.equal(get(selection).value,"");
 assert.ok(!find(key("session-stale")));await click(submit);assert.equal(reads[0].session_id,null);
 assert.equal(new URL(window.location.href).searchParams.get("sim_session"),null);
});
test("E • une ancienne réponse d’aperçu n’écrase pas la nouvelle cible saisie",async t=>{
 const gate=deferred();let signal;
 const {get,type,click,reads,changes}=await form(t,{read:async(req,s,n)=>{if(n===1){signal=s;return gate.promise;}return preview(req);}});
 await type(host,"ancien.example.org");await click(submit);assert.equal(signal.aborted,false);
 await type(host,"nouveau.example.org");assert.equal(signal.aborted,true);await click(submit);assert.equal(changes.at(-1).host,"nouveau.example.org");
 await flush(()=>gate.resolve(preview(reads[0])));assert.equal(changes.at(-1).host,"nouveau.example.org");assert.equal(get(host).value,"nouveau.example.org");
});
test("M338-AIG-E-AIG-007 • l’horodatage de la synthèse d’activité doit accepter le détail dépliable sans paragraphe intermédiaire",async t=>{
 const {get}=await cards(t,{onJumpTab(){}});
 const caption=get("egress-summary-scope-note");assert.ok(caption.querySelector("details > summary"));
 assert.notEqual(caption.tagName,"P");
});
