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
const make=(name,text)=>new window.File([text],name,{type:"application/pdf"});
const candidate=(...files)=>({length:files.length,item:index=>files[index]??null});
const zone="documents",input=zone+"-input";
async function control(t,options={}){
 const chosen=[],errors=[];const ui=await mount(t,"components/ovpt-ui/OvptFileUpload",{
  testId:zone,label:"Pièces",buttonLabel:"Ajouter",hint:"PDF",accept:".pdf",maxSizeBytes:6,
  onFilesSelected:files=>chosen.push(files),onValidationError:(error,file)=>errors.push([error,file.name]),...options});
 const fire=(type,files,other=null)=>flush(()=>{
  const e=new Event(type,{bubbles:true,cancelable:true});
  Object.defineProperties(e,{dataTransfer:{value:{files}},relatedTarget:{value:other}});
  ui.get(zone).dispatchEvent(e);
 });
 const pick=files=>flush(()=>{
  const el=ui.get(input);Object.defineProperty(el,"files",{value:files,configurable:true});
  el.dispatchEvent(new Event("change",{bubbles:true}));
 });
 return {...ui,chosen,errors,fire,pick};
}
test("F • document trop grand puis document valide à la limite exacte, même résultat au dépôt et dans le sélecteur simple",async t=>{
 const {fire,pick,chosen,errors,get}=await control(t);
 const accepted=make("Été & hiver.pdf","ééé"),omitted=make("Autre.pdf","abc");
 const files=candidate(null,make("Volumineux.pdf","éééé"),accepted,omitted);
 await fire("drop",files);await pick(files);
 assert.deepEqual(errors,[["file-too-large","Volumineux.pdf"],["file-too-large","Volumineux.pdf"]]);
 assert.equal(chosen.length,2);
 for(const items of chosen){assert.equal(items.length,1);assert.equal(items[0]===accepted,true);assert.equal(items[0].size,6);}
 assert.equal(get(input).value,"");assert.equal(get(input).multiple,false);
});
test("F • sélections multiples, retenue des fichiers valides et changement de mode entre deux envois locaux",async t=>{
 const {fire,patch,chosen,errors,get}=await control(t,{multiple:true});
 const source=candidate(make("A.pdf","a"),make("B.pdf","bbbbbbb"),make("C.pdf","c"));
 await fire("dragover",source);assert.equal(get(zone).dataset.dragging,"true");
 await fire("drop",source);assert.equal(get(zone).dataset.dragging,"false");assert.deepEqual(chosen[0].map(x=>x.name),["A.pdf","C.pdf"]);
 assert.deepEqual(errors,[["file-too-large","B.pdf"]]);await patch({multiple:false,disabled:true});
 await fire("drop",source);assert.equal(chosen.length,1);await patch({disabled:false});await fire("drop",source);
 assert.deepEqual(chosen[1].map(x=>x.name),["A.pdf"]);
});
test("F • un mouvement quittant réellement la zone retire sa mise en évidence sans transmettre le fichier",async t=>{
 const {fire,get,chosen}=await control(t);const files=candidate(make("Test.pdf","doc"));
 await fire("dragover",files);assert.equal(get(zone).dataset.dragging,"true");
 await fire("dragleave",files,document.body);assert.equal(get(zone).dataset.dragging,"false");assert.equal(chosen.length,0);
});
test("M338-AIG-F-AIG-006 • le passage sur un libellé à l’intérieur de la zone ne doit pas simuler une sortie de la zone",async t=>{
 const {fire,get,chosen}=await control(t);const files=candidate(make("Projet.pdf","abc"));
 await fire("dragover",files);assert.equal(get(zone).dataset.dragging,"true");
 const inside=get(zone+"-label");assert.ok(get(zone).contains(inside));await fire("dragleave",files,inside);
 assert.equal(chosen.length,0);assert.equal(get(zone).dataset.dragging,"true");
});
test("M338-AIG-F-AIG-007 • désactiver la zone pendant un survol doit retirer l’état actif même avant la fin du geste",async t=>{
 const {fire,get,patch}=await control(t);const files=candidate(make("Rapport.pdf","abc"));
 await fire("dragover",files);await patch({disabled:true});assert.equal(get(input).disabled,true);
 const whileDisabled=get(zone).dataset.dragging;await patch({disabled:false});
 assert.deepEqual([whileDisabled,get(zone).dataset.dragging],["false","false"]);
});
test("M338-AIG-F-AIG-008 • le remplacement d’une liste contenant deux fichiers homonymes ne doit pas laisser une ligne fantôme",async t=>{
 const {get,patch}=await control(t,{multiple:true,selectedFiles:["Nord.pdf","Nord.pdf","Sud.pdf"]});
 const chips=()=>[...get(zone+"-files").querySelectorAll("li")].map(el=>el.textContent);
 assert.deepEqual(chips(),["Nord.pdf","Nord.pdf","Sud.pdf"]);
 await patch({selectedFiles:["Sud.pdf"]});
 assert.deepEqual(chips(),["Sud.pdf"]);
});
