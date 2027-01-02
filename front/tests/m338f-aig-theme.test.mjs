import test from "node:test";
import assert from "node:assert/strict";

let revision=0;
async function themeEngine(t,{cache="system",denyStorage=false,system=true}={}){
 const changes=[],rules=[],callbacks=new Map(),storage=new Map([["ovpt_theme",cache]]),media={matches:system};
 const remember=(k,value)=>{if(denyStorage)throw new Error("unavailable");storage.set(k,value);};
 let listeners=0;
 media.addEventListener=(name,fn)=>{listeners++;callbacks.set("media",fn);};
 const root={dataset:{}};
 const localStorage={getItem:k=>{if(denyStorage)throw new Error("unavailable");return storage.get(k)??null;},setItem:remember};
 const document={documentElement:root,head:{appendChild:node=>{rules.push(node);}},
  querySelector:()=>rules[0]??null,querySelectorAll:()=>[],
  get cookie(){throw new Error("preference not available");},
  set cookie(value){throw new Error("preference not available");},
  createElement:()=>({getAttribute(k){return this[k];},setAttribute(k,v){this[k]=v;}})};
 const window={location:new URL("https://example.invalid"),localStorage,matchMedia:()=>media,
  addEventListener:(type,fn)=>callbacks.set(type,fn)};
 const state={document,window,localStorage};const previous=new Map();
 for(const key of [...Object.keys(state),"OvptTheme"])previous.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
 t.after(()=>{for(const [k,v]of previous)if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];});
 Object.assign(globalThis,state);
 await import("../public/theme-init.js?m338f="+(++revision));const initial={...root.dataset};
 await import("../public/theme-sync.js?m338f="+revision);
 const engine=globalThis.OvptTheme;
 return {root,initial,rules,callbacks,media,engine,storage,listenerCount:()=>listeners};
}
test("F • le démarrage et le moteur interactif restent d’accord avec les trois préférences malgré le stockage indisponible",async t=>{
 const {root,initial,engine,rules,media,callbacks,listenerCount}=await themeEngine(t,{denyStorage:true});
 assert.deepEqual(initial,{theme:"dark",themePreference:"system"});assert.deepEqual(root.dataset,initial);
 engine.init();engine.init();assert.equal(listenerCount(),1);assert.equal(rules.length,1);
 media.matches=false;callbacks.get("media")();assert.equal(root.dataset.theme,"light");assert.equal(rules[0].content,"light dark");
 engine.toggle();assert.equal(root.dataset.theme,"dark");assert.equal(rules[0].content,"dark");
 engine.setPreference("system");assert.deepEqual(root.dataset,{theme:"light",themePreference:"system"});
});
test("F • un observateur qui se désinscrit ou rejoint la diffusion pendant un geste ne perturbe pas ceux déjà affichés",async t=>{
 const {engine,root,storage}=await themeEngine(t,{cache:"light"});
 const order=[];let pre;
 pre=engine.subscribe(s=>{order.push("premier "+s.theme);pre();engine.subscribe(x=>order.push("tardif "+x.theme));});
 engine.subscribe(()=>{throw new Error("widget démonté");});engine.subscribe(x=>order.push("second "+x.theme));
 engine.toggle();assert.deepEqual(order,["premier dark","second dark"]);engine.toggle();
 assert.deepEqual(order,["premier dark","second dark","second light","tardif light"]);
 assert.equal(root.dataset.theme,"light");assert.equal(storage.get("ovpt_theme"),"light");
});
test("F • événements système et choix explicite suivent le dernier changement sans notification de thème vide",async t=>{
 const {engine,callbacks,media,root}=await themeEngine(t,{cache:"light"});
 const notices=[];engine.subscribe(x=>notices.push(x.theme));
 callbacks.get("storage")({key:"ovpt_theme",newValue:"system"});assert.equal(root.dataset.theme,"dark");
 media.matches=false;callbacks.get("media")();assert.equal(engine.getTheme(),"light");
 callbacks.get("storage")({key:"ovpt_theme",newValue:"dark"});media.matches=true;callbacks.get("media")();
 assert.equal(engine.getTheme(),"dark");assert.deepEqual(notices,["dark","light","dark"]);
});
test("M338-AIG-F-AIG-004 • le dernier état livré aux observateurs doit rester le choix courant si une autre préférence est appliquée pendant la diffusion",async t=>{
 const {root,engine,storage}=await themeEngine(t,{cache:"light"});
 const seen=[];
 engine.subscribe(x=>{if(x.theme==="dark")engine.setPreference("light");});
 engine.subscribe(x=>seen.push(x.theme));
 engine.setPreference("dark");
 assert.equal(engine.getTheme(),"light");assert.equal(root.dataset.theme,"light");assert.equal(storage.get("ovpt_theme"),"light");
 assert.equal(seen.at(-1),engine.getTheme());
});
