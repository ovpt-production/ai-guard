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
import {event,page} from "./human-fixtures.mjs";
const subject=(i,role,name,decision)=>({metadata:{...event().metadata,id:marker(i),actor_display_name:role,
 resource:{kind:"session",resource_id:marker(100+i)},resource_display_name:name,decision,received_at:stamp,
 data_workspace_slug:"equipe-"+i,data_workspace_id:marker(400+i)},content:null});
const north=subject(1,"Anaïs, D.","Relecture Nord","review"),south=subject(2,"Bureau Sud","Relecture Sud","allow");
const packet=items=>page("office",items,{live_cursor:null});
async function journal(t,extra={},path="/audit"){
 const api={recentEvents:async()=>packet([north,south]),events:async()=>packet([north]),...extra};
 return mount(t,"views/JournalView",{context:admin(),api,refreshSignal:0},{path});
}
const menu="journal-export-menu",search="journal-search-input",panel="journal-inspection-drawer";
function downloads(t){
 const links=[],blobs=new Map();
 t.mock.method(URL,"createObjectURL",blob=>{const key="blob:fixture-"+(blobs.size+1);blobs.set(key,blob);return key;});
 const capture=ev=>{const a=ev.target.closest?.("a[download]");if(!a)return;ev.preventDefault();links.push([a.download,blobs.get(a.href)]);};
 document.addEventListener("click",capture,true);
 t.after(()=>document.removeEventListener("click",capture,true));
 return links;
}
test("E • filtrer le tableau et vérifier le contenu exact des deux téléchargements en français puis en anglais",async t=>{
 const files=downloads(t);
 const {get,click,type,press,lang}=await journal(t);
 await type(search,"Nord");await click("journal-filter-review");assert.match(get("journal-shown-count").textContent,/1\s*\/\s*2/);
 for(const language of ["fr","en"]){
  if(language==="en")await lang(language);
  for(const kind of ["csv","md"]){
   await press(menu,"ArrowDown");const label=get("journal-export-scope").textContent;
   assert.match(label,/1/);assert.match(label,/2/);const count=files.length;
   await click("journal-export-"+kind);assert.equal(files.length,count+1);
   const [filename,file]=files.at(-1),text=await file.text();
   assert.match(filename,new RegExp("^ai-guard-journal-[0-9-]+[.]"+kind+"$"));
   assert.ok(text.includes("Anaïs, D."));assert.match(text,/Relecture Nord/);assert.match(text,/Equipe 1/);
   assert.doesNotMatch(text,/Relecture Sud|Bureau Sud|Equipe 2/);
   if(kind==="csv"){
    assert.equal(file.type,"text/csv;charset=utf-8");const lines=text.trimEnd().split("\r\n");
    assert.equal(lines.length,2);assert.equal(lines[0].split(",").length,9);assert.ok(lines[1].includes('"Anaïs, D."'));
   }else{
    assert.equal(file.type,"text/markdown;charset=utf-8");
    const table=text.split("\n").filter(x=>x.startsWith("|"));assert.equal(table.length,3);assert.ok(table[2].includes(stamp));
   }
  }
 }
 assert.notEqual((await files[0][1].text()).split("\n")[0],(await files[2][1].text()).split("\n")[0]);
 await type(search,"introuvable");assert.equal(get(menu).disabled,true);assert.equal(files.length,4);
});
test("E • la liste principale et l’inspection gardent le nom humain, les références restent repliées jusqu’au geste explicite",async t=>{
 const {el,get,find,click,type}=await journal(t);
 await type(search,"Relecture Nord");await click("journal-filter-review");
 assert.match(el.textContent,/Relecture Nord/);assert.ok(!el.textContent.includes(marker(101)));
 await click("journal-inspect-btn");assert.equal(get(panel).open,true);
 const details=panel+"-tech-details-toggle";
 assert.equal(get(details).getAttribute("aria-expanded"),"false");assert.equal(get(panel).querySelector("pre"),null);
 assert.ok(!get(panel).textContent.includes(marker(101)));await click(details);
 assert.equal(get(details).getAttribute("aria-expanded"),"true");assert.ok(get(panel).textContent.includes(marker(101)));
 await click(details);assert.ok(!get(panel).textContent.includes(marker(101)));
 await click(panel+"-close");assert.equal(get(panel).open,false);assert.equal(window.location.pathname,"/audit");
});
test("E • actualiser la liste réapplique le verdict choisi et synchronise la sélection lors du retour navigateur",async t=>{
 let n=0;
 const {get,click,patch,back}=await journal(t,{recentEvents:async()=>packet(++n===1?[north,south]:[north,south,subject(3,"Bureau Est","Relecture Est","review")])});
 await click("journal-filter-review");assert.match(get("journal-shown-count").textContent,/1\s*\/\s*2/);
 await patch({refreshSignal:1});assert.match(get("journal-shown-count").textContent,/2\s*\/\s*3/);
 await back("/audit?decision=allow");assert.equal(get("journal-filter-allow").getAttribute("aria-pressed"),"true");
 assert.match(get("journal-shown-count").textContent,/1\s*\/\s*3/);
});
test("M338-AIG-E-AIG-003 • le résultat de la recherche distante doit utiliser le nom de la ressource disponible comme le tableau principal",async t=>{
 const {el,get,type,click}=await journal(t);
 assert.ok(!el.textContent.includes(marker(101)));assert.match(el.textContent,/Relecture Nord/);
 await type("m321-journal-server-q","Relecture Nord");await click("m321-journal-server-submit");
 const found=get("m321-journal-server-results").textContent;
 assert.deepEqual({label:found.includes("Relecture Nord"),raw:found.includes(marker(101))},{label:true,raw:false});
});
