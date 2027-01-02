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
// The following tests operate only on the draft and the steps of the UI.
// Every result is synthetic. Nothing is submitted to a production service.
const id=name=>"egress-wizard-"+name;
const session=id("session-combobox"),scope=id("scope-select"),ttl=id("ttl-select"),cancel=id("cancel-btn");
const close=id("save-draft-close"),bulk=id("bulk-input"),draftFilter=id("dest-filter"),preview=id("simulate-btn");
const dest=i=>({host:"report"+i+".example.org",port:443,protocol:"https"});
const draft=(rows=[],extra={})=>({selector:"tenant",ttlHours:24,destinations:rows,...extra});
const rows=[{id:uuid,label:"Atelier Nord"},{id:secondUuid,label:"Atelier Sud"}];
const report=(r,patch={})=>({version:1,dry_run:true,valid:true,kind:"egress_policy_preview",evaluated_at:stamp,verdict:"allow",
 summary_fr:"Aperçu de la liste",summary_en:"List preview",reason_code:"ok",checks:[],conflicts:[],
 normalized_destinations:r.destinations,read_receipt:{request_id:uuid,audit_event_id:secondUuid,received_at:stamp},...patch});
const preset=(name,destinations,time)=>({id:name,label_fr:"Équipe "+name,label_en:"Team "+name,description_fr:"Exemple",
 description_en:"Example",ttl_hours:time,destinations});
const caps={catalog:{known_hosts:[{host:"list.example.org",port:443,protocol:"https",label_fr:"Entrée Nord",label_en:"North",category:"office"}],
 security_presets:[preset("north",[dest(1),dest(2)],4),preset("empty",[],1)]},features:{ai_assistant_enabled:false}};
async function editor(t,props={}){
 const receipts=[],actions=[],previews=[],saved=[];
 const api={simulatePolicy:async req=>{previews.push(req);return report(req);}};
 const ui=await mount(t,"components/EgressPolicyWizardModal",{open:true,api,capabilities:caps,existingPolicies:[],availableSessions:rows,
  onRetrySessions:()=>actions.push("retry"),onLoadMoreSessions:()=>actions.push("more"),
  onClose:()=>actions.push("close"),onDiscardDraft:()=>actions.push("discard"),onSaveDraftOnClose:d=>saved.push(d),
  onCommitted:()=>receipts.push("unexpected"),...props},{path:"/egress/new"});
 t.after(()=>assert.deepEqual(receipts,[]));
 return {...ui,previews,saved,actions};
}
test("E • saisie dans le brouillon, reprendre l’édition, fermer avec sauvegarde puis rouvrir",async t=>{
 const {get,find,type,click,patch,actions,saved}=await editor(t,{initialDraft:draft([dest(8)])});
 await type(ttl,"4");assert.equal(get(ttl).value,"4");
 await type(scope,"session");assert.equal(get(scope).value,"session");
 await click(session);await type(session+"-search","Sud");await click(session+"-option-"+secondUuid);
 assert.match(get(session).textContent,/Sud/);await click(cancel);
 get(id("discard-confirm"));assert.equal(get(ttl).disabled,true);
 await click(id("discard-cancel"));assert.equal(get(ttl).value,"4");assert.equal(get(ttl).disabled,false);
 assert.equal(get(scope).value,"session");await click(cancel);await click(close);
 assert.deepEqual(actions,["close"]);assert.equal(saved[0].ttlHours,4);assert.equal(saved[0].sessionId,secondUuid);
 assert.deepEqual(saved[0].destinations,[dest(8)]);await patch({open:false});await patch({open:true,initialDraft:saved[0],editingSavedDraft:true});
 assert.match(get(session).textContent,/Sud/);assert.equal(get(ttl).value,"4");
});
test("E • annuler un second brouillon préserve la première sauvegarde puis abandonner explicitement sa reprise",async t=>{
 const {get,type,click,patch,saved,actions}=await editor(t,{hasSavedDraft:true});
 await type(ttl,"4");await click(cancel);get(id("discard-distinct-notice"));
 await click(id("discard-confirm-btn"));assert.deepEqual(actions,["close"]);assert.deepEqual(saved,[]);
 await patch({open:false});await patch({open:true,initialDraft:draft([dest(2)]),editingSavedDraft:true});
 await type(ttl,"4");await click(cancel);get(id("discard-resumed-notice"));
 await click(id("discard-confirm-btn"));assert.deepEqual(actions,["close","discard","close"]);
});
test("E • le choix de session garde le dernier lot reçu, distingue les deux états d’échec et reste modifiable après relance",async t=>{
 const {get,click,type,patch,actions,find}=await editor(t,{availableSessions:[rows[0]],sessionsStatus:"partial",sessionsHasMore:true});
 await type(scope,"session");assert.match(get(id("sessions-source-status")).textContent,/1 session/);
 await click(id("load-more-sessions"));assert.deepEqual(actions,["more"]);
 await patch({sessionsStatus:"error",sessionsError:"lecture interrompue"});await click(id("retry-sessions"));
 await patch({sessionsStatus:"stale",sessionsLoadedAt:stamp});get("relative-time-disclosure");await click(id("retry-sessions"));
 await patch({availableSessions:rows,sessionsStatus:"ready",sessionsHasMore:false});assert.ok(!find(id("sessions-source-status")));
 await click(session);await click(session+"-option-"+secondUuid);assert.match(get(session).textContent,/Sud/);
 assert.deepEqual(actions,["more","retry","retry"]);
});
test("E • import partiel, correction de la ligne refusée, filtre, suppression de la bonne ligne puis restauration de toute la liste",async t=>{
 const {el,get,find,click,type,previews}=await editor(t);
 const accepted=Array.from({length:8},(_,i)=>dest(i+1).host+":443");
 await click(id("bulk-toggle"));await type(bulk,[...accepted,"report9.example.org:70000"].join("\n"));
 assert.equal(get(bulk).value.split("\n").length,9);await click(id("bulk-apply"));get(id("bulk-issues"));
 await click(id("bulk-reopen-fix"));assert.match(get(bulk).value,/report9/);assert.doesNotMatch(get(bulk).value,/report1\./);
 await type(bulk,"report9.example.org:443");await click(id("bulk-apply"));assert.ok(!find(id("bulk-issues")));
 await type(draftFilter,"introuvable");get(id("draft-filter-empty"));await click(id("clear-filter-btn"));assert.equal(get(draftFilter).value,"");
 await type(draftFilter,"report7");assert.match(get(id("remove-dest-6")).parentNode.textContent,/report7/);
 await click(id("remove-dest-6"));get(id("draft-filter-empty"));await click(id("clear-filter-btn"));
 await click(id("clear-all"));assert.equal(el.querySelectorAll('[data-testid^="egress-wizard-remove-dest-"]').length,0);
 await click(id("preset-undo-btn"));assert.equal(el.querySelectorAll('[data-testid^="egress-wizard-remove-dest-"]').length,8);
 await click(preview);assert.deepEqual(previews[0].destinations.map(x=>x.host),[1,2,3,4,5,6,8,9].map(n=>dest(n).host));
 await click(id("back-btn"));assert.equal(el.querySelectorAll('[data-testid^="egress-wizard-remove-dest-"]').length,8);
});
test("E • mode prédéfini, durée, annulation de remplacement, choix dans le catalogue et correction de port avant l’aperçu",async t=>{
 const {el,get,find,click,type,lang,previews}=await editor(t,{initialDraft:draft([dest(9)])});
 await click("egress-preset-north");assert.equal(get(ttl).value,"4");assert.equal(get("egress-preset-north").getAttribute("aria-pressed"),"true");
 await click(id("preset-undo-btn"));assert.equal(get(ttl).value,"24");assert.match(get(id("remove-dest-0")).parentNode.textContent,/report9/);
 const host=id("host-combobox");await click(host);await type(host+"-search","Entrée Nord");
 await click(host+"-option-list.example.org");await type(id("port-input"),"70000");await click(id("add-dest"));
 get(id("port-error"));assert.equal(el.querySelectorAll('[data-testid^="egress-wizard-remove-dest-"]').length,1);
 await type(id("port-input"),"443");await click(id("add-dest"));assert.ok(!find(id("port-error")));
 await lang("en");await click(preview);assert.deepEqual(previews[0].destinations.map(x=>x.host),["report9.example.org","list.example.org"]);
 get(id("step-2"));await click(id("back-btn"));assert.match(get(id("remove-dest-1")).parentNode.textContent,/list\.example\.org/);
});
test("M338-AIG-E-AIG-005 • sauvegarder et rouvrir un brouillon doit restituer les lignes d’import non encore intégrées",async t=>{
 const {get,find,type,click,patch,saved}=await editor(t,{initialDraft:draft([dest(3)])});
 const raw="report4.example.org:443\nreport5.example.org:443";
 await click(id("bulk-toggle"));await type(bulk,raw);await click(cancel);await click(close);
 assert.deepEqual(saved[0].destinations,[dest(3)]);await patch({open:false});await patch({open:true,editingSavedDraft:true,initialDraft:saved[0]});
 if(!find(bulk))await click(id("bulk-toggle"));
 assert.equal(get(bulk).value,raw);
});
test("E • l’aperçu en erreur bloque l’étape suivante, la suggestion explicite réutilise la nouvelle liste et le retour reste sans publication",async t=>{
 const previews=[],explanations=[],lookups=[];
 const api={simulatePolicy:async req=>{
  previews.push(req);return report(req,previews.length===1?{valid:false,conflicts:[{code:"duplicate",severity:"error",
   message_fr:"Doublon",message_en:"Duplicate",field:"destinations"}]}:{});
 },explainPolicy:async req=>{explanations.push(req);return {
  source:"deterministic",explanation_fr:"Proposition à relire",explanation_en:"Review this proposal",root_causes:[],
  server_validation:{valid:true,errors:[],warnings:[]},proposed_destinations:[dest(9)],proposed_patch:{summary_fr:"Correction",summary_en:"Review",remove_hosts:[dest(1).host],add_destinations:[dest(9)],recommended_ttl_hours:4}
 };},inspectEgressPolicy:async x=>{lookups.push(x);return {head:{presence:"absent"},selector:{kind:"tenant"},tenant_ceiling:{status:"absent"},
  observed_at:stamp,scope:{tenant_id:"office",control_namespace_uuid:uuid},session_resource:"not_applicable"};}};
 const {get,find,click,lang}=await editor(t,{api,initialDraft:draft([dest(1)])});
 await click(preview);assert.equal(get(id("next-btn")).disabled,true);assert.match(get(id("conflicts")).textContent,/Doublon/);
 await lang("en");assert.match(get(id("conflicts")).textContent,/Duplicate/);
 await click(id("ai-explain-btn"));assert.equal(explanations.length,1);assert.equal(explanations[0].locale,"en");
 assert.match(get(id("ai-proposal")).textContent,/Review this proposal/);assert.equal(previews.length,1);assert.equal(lookups.length,0);
 await click(id("apply-ai-btn"));assert.equal(previews.length,2);assert.deepEqual(previews[1].destinations,[dest(9)]);
 assert.equal(previews[1].ttl_hours,4);assert.equal(get(id("next-btn")).disabled,false);assert.equal(lookups.length,0);
 await click(id("next-btn"));assert.equal(lookups.length,1);get(id("step-3"));
 await click(id("back-btn"));get(id("step-2"));await click(id("back-btn"));assert.equal(get(ttl).value,"4");
 assert.match(get(id("remove-dest-0")).parentNode.textContent,/report9/);assert.ok(!find(id("remove-dest-1")));
});
test("E • une ancienne réponse d’aperçu ne doit pas faire avancer un nouveau brouillon",async t=>{
 const hold=deferred();let signal,submitted;
 const api={simulatePolicy:async(r,s)=>{submitted=r;signal=s;return hold.promise;}};
 const {get,patch,click,find}=await editor(t,{api,initialDraft:draft([dest(1)])});
 await click(preview);assert.equal(get(cancel).disabled,true);
 await patch({open:false});assert.equal(signal.aborted,true);
 await patch({open:true,initialDraft:draft([dest(2)])});assert.match(get(id("remove-dest-0")).parentNode.textContent,/report2/);
 await flush(()=>hold.resolve(report(submitted)));assert.ok(!find(id("step-2")));assert.equal(get(preview).disabled,false);
 assert.match(get(id("remove-dest-0")).parentNode.textContent,/report2/);
});
test("E • reprendre un aperçu interrompu sans effacer le champ et relire le brouillon corrigé à l’étape de confirmation",async t=>{
 const calls=[];let reads=0;
 const api={simulatePolicy:async r=>{calls.push(r);if(calls.length===1)throw new Error("interrompu");return report(r);},
  inspectEgressPolicy:async()=>{if(++reads===1)throw new Error("indisponible");
   return {head:{presence:"absent"},selector:{kind:"tenant"},tenant_ceiling:{status:"absent"},observed_at:stamp,scope:{tenant_id:"office",control_namespace_uuid:uuid}};}};
 const {get,click,type,find}=await editor(t,{api,initialDraft:draft([dest(1),dest(2)])});
 await click(id("remove-dest-1"));await click(preview);get(id("sim-error"));assert.equal(get(id("next-btn")).disabled,true);
 await click(id("back-btn"));assert.match(get(id("remove-dest-0")).parentNode.textContent,/report1/);
 await type(ttl,"4");await click(preview);assert.deepEqual(calls.map(x=>x.destinations),[[dest(1)],[dest(1)]]);
 await click(id("next-btn"));assert.ok(!find(id("step-3")));get(id("inline-error"));await click(id("next-btn"));
 get(id("step-3"));assert.equal(reads,2);assert.ok(!find(id("inline-error")));
});
test("M338-AIG-E-AIG-006 • un message de valeur numérique invalide doit suivre la langue de son écran",async t=>{
 const {get,click,type,lang}=await editor(t);
 const host=id("host-combobox");await click(host);await click(host+"-option-list.example.org");
 await type(id("port-input"),"70000");await click(id("add-dest"));
 const before=get(id("port-error")).textContent,caption=get(id("add-dest")).textContent;
 await lang("en");assert.notEqual(get(id("add-dest")).textContent,caption);assert.equal(get(id("port-input")).value,"70000");
 const current=get(id("port-error")).textContent;
 await type(id("port-input"),"70001");await click(id("add-dest"));
 const recomputed=get(id("port-error")).textContent;assert.notEqual(recomputed,before);assert.equal(current,recomputed);
});
