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
const quota={held_workers:"2",max_active_workers:"10",held_cpu_millis:"9001",max_cpu_millis:"13000",
 held_memory_bytes:"9007199254740993",max_memory_bytes:"18014398509481986"};
const digits=node=>node.textContent.replace(/[^0-9/]/g,"");
test("E • l’ouverture native du détail en octets garde chaque chiffre au-delà de 2 puissance 53 et reste ouverte au changement de langue",async t=>{
 const {get,click,lang,patch}=await mount(t,"components/charts/QuotaGaugeChart",{quota});
 const disclosure="quota-memory-exact-toggle",exact="quota-memory-exact-bytes";
 const details=()=>get(disclosure).closest("details");
 assert.equal(details().open,false);
 const original=get(disclosure).textContent;await click(disclosure);assert.equal(details().open,true);
 assert.equal(digits(get(exact)),quota.held_memory_bytes+"/"+quota.max_memory_bytes);
 await lang("en");assert.notEqual(get(disclosure).textContent,original);assert.equal(details().open,true);
 assert.equal(digits(get(exact)),quota.held_memory_bytes+"/"+quota.max_memory_bytes);
 await patch({quota:{...quota,held_memory_bytes:"123",max_memory_bytes:"445"}});
 assert.equal(digits(get(exact)),"123/445");await click(disclosure);assert.equal(details().open,false);
});
test("E • les ratios déclarent une limite nulle, un dépassement inférieur au dixième et un niveau strictement positif",async t=>{
 const {el,patch}=await mount(t,"components/charts/QuotaGaugeChart",{quota:{...quota,max_active_workers:"0",
  held_cpu_millis:"10001",max_cpu_millis:"10000",held_memory_bytes:"1"}});
 const percentages=()=>[...el.querySelectorAll('[role="img"]')].map(n=>n.getAttribute("aria-label"));
 assert.match(percentages()[0],/—/);assert.match(percentages()[1],/> 100%/);assert.match(percentages()[2],/<.*0,1/);
 await patch({quota:{...quota,held_cpu_millis:"10250",max_cpu_millis:"10000",held_memory_bytes:"0",max_memory_bytes:"0"}});
 assert.match(percentages()[1],/102,5%/);assert.match(percentages()[2],/—/);
});
test("E • ouvrir les tranches horaires, distinguer l’inconnu de zéro, changer la langue et refermer",async t=>{
 const points=[
  {label:"10",rangeLabel:"10-11 UTC",allow:3,review:1,deny:2,p50Ms:1.75,p95Ms:25.5},
  {label:"11",rangeLabel:"11-12 UTC",allow:0,review:0,deny:0,indeterminate:true},
  {label:"12",rangeLabel:"12-13 UTC",allow:1,review:0,deny:0},
  {label:"13",rangeLabel:"13-14 UTC",allow:0,review:0,deny:0}
 ];
 const {el,get,find,click,lang,patch}=await mount(t,"components/charts/ActivityLatencyChart",{points,showLatency:true});
 const key="activity-buckets-toggle",table="activity-buckets-table";
 const rows=()=>[...get(table).querySelectorAll("tbody tr")].map(tr=>[...tr.cells].map(n=>n.textContent));
 const verify=on=>{assert.equal(get(key).getAttribute("aria-expanded"),String(on));assert.equal(get(table).closest('[role="region"]').hidden,!on);};
 verify(false);await click(key);verify(true);
 assert.deepEqual(rows()[0],["10-11 UTC","3","1","2","1,8 ms","25,5 ms"]);
 assert.equal(rows()[1].length,2);assert.notEqual(rows()[2].at(-1),"—");assert.equal(rows()[3].at(-1),"—");
 const fr=rows()[1][1];await lang("en");verify(true);assert.notEqual(rows()[1][1],fr);assert.equal(rows()[0][5],"25.5 ms");
 await click(key);verify(false);await patch({points:[]});assert.ok(!find(key));
});
test("E • le déclencheur du choix de fichiers atteint l’entrée native et transmet la sélection acceptée une seule fois",async t=>{
 const accepted=[],refused=[];
 const {el,get,click,patch}=await mount(t,"components/ovpt-ui/OvptFileUpload",{testId:"evidence",label:"Pièces",buttonLabel:"Choisir",
  multiple:true,maxSizeBytes:4,onFilesSelected:files=>accepted.push(files.map(x=>x.name)),onValidationError:(why,x)=>refused.push([why,x.name])});
 const file=get("evidence-input");let opened=0;
 file.addEventListener("click",()=>opened++);await click("evidence-trigger");assert.equal(opened,1);
 const items=[new window.File(["éé"],"quatre.txt"),new window.File(["ééa"],"cinq.txt")];
 Object.defineProperty(file,"files",{value:{length:2,item:i=>items[i]},configurable:true});
 await flush(()=>file.dispatchEvent(new Event("change",{bubbles:true})));
 assert.deepEqual(accepted,[["quatre.txt"]]);assert.deepEqual(refused,[["file-too-large","cinq.txt"]]);
 await patch({selectedFiles:accepted[0],disabled:true});assert.match(get("evidence-files").textContent,/quatre\.txt/);
 await flush(()=>get("evidence-trigger").click());assert.equal(opened,1);
});
test("E • ouvrir le menu Radix dans son dialogue, sélectionner Sud puis refermer et retrouver le texte du choix réel",async t=>{
 const reports=[];
 const {el,get,find,press,patch}=await mount(t,"ui/RadixPrimitives",{value:"A",onValueChange:x=>reports.push(x),
  ariaLabel:"Équipe",options:[{label:"Nord",value:"A"},{label:"Sud",value:"B"}],placeholder:"Choix",dataTestId:"field"},{name:"RadixSelect",dialog:true});
 assert.equal(get("field").textContent,"Nord");await press("field","ArrowDown");
 assert.equal(get("field").getAttribute("aria-expanded"),"true");assert.equal(get("field-option-B").closest("dialog")===el,true);assert.equal(get("field-option-A").getAttribute("aria-checked"),"true");
 await flush(()=>get("field-option-B").click());assert.deepEqual(reports,["B"]);await patch({value:reports[0]});
 assert.equal(get("field").textContent,"Sud");assert.equal(get("field").getAttribute("aria-expanded"),"false");
});
