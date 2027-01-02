import { test } from "node:test";
import assert from "node:assert/strict";

let revision = 0;
async function start(t,{saved,system=false,origin="https://ai-guard.cloud.demo.ovpt.ai",unavailable=false,legacy=false,head=true}={}) {
  const events=new Map(),storage=new Map(),media={matches:system},subscriber={};
  if(saved) storage.set("ovpt_theme",saved);
  media[legacy?"addListener":"addEventListener"]=(...args)=>{subscriber.media=args.at(-1);};
  const prefs={
    getItem:k=>storage.get(k)??null,
    setItem:(k,v)=>storage.set(k,v),
  };
  const doc={
    documentElement:{dataset:{}},head:head?{appendChild:el=>{doc.meta=el;}}:null,
    querySelector:()=>doc.meta??null,querySelectorAll:()=>[],
    createElement:()=>({getAttribute(k){return this[k];},setAttribute(k,v){this[k]=v;}}),
    get cookie(){if(unavailable)throw new Error("storage unavailable");return "";},
    set cookie(v){if(unavailable)throw new Error("storage unavailable");},
  };
  const window={location:new URL(origin),localStorage:prefs,matchMedia:()=>media,
    addEventListener:(k,fn)=>events.set(k,fn)};
  const state={document:doc,window,localStorage:prefs};
  const previous=new Map();
  for(const name of [...Object.keys(state),"OvptTheme"])previous.set(name,Object.getOwnPropertyDescriptor(globalThis,name));
  t.after(()=>{for(const [k,v] of previous) if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];});
  Object.assign(globalThis,state);
  await import("../public/theme-init.js?boot="+(++revision));
  const initial=doc.documentElement.dataset.theme;
  await import("../public/theme-sync.js?sync="+revision);
  return {theme:globalThis.OvptTheme,doc,initial,events,media,subscriber,storage};
}

test("theme automatic mode tracks OS changes until a manual choice",async t=>{
  const {theme,doc,initial,events,media,subscriber,storage}=await start(t);
  assert.equal(initial,"light");
  assert.equal(theme.getPreference(),"system");
  const history=[];
  const unsubscribe=theme.subscribe(v=>history.push(v.theme));
  media.matches=true;
  subscriber.media();
  assert.equal(theme.getTheme(),"dark");
  assert.equal(doc.meta.content,"light dark");
  assert.equal(theme.toggle().theme,"light");
  assert.equal(storage.get("ovpt_theme"),"light");
  assert.equal(doc.meta.content,"light");
  subscriber.media();
  assert.equal(theme.getTheme(),"light");
  events.get("storage")({key:"unrelated",newValue:"dark"});
  assert.equal(theme.getTheme(),"light");
  events.get("storage")({key:"ovpt_theme",newValue:"dark"});
  assert.equal(theme.getPreference(),"dark");
  assert.equal(doc.meta.content,"dark");
  unsubscribe();
  events.get("storage")({key:"ovpt_theme",newValue:null});
  assert.equal(theme.getPreference(),"system");
  assert.deepEqual(history,["dark","light","dark"]);
});

test("saved mode wins on load and the older media listener API is supported",async t=>{
  const {theme,initial,subscriber,doc}=await start(t,{saved:"light",system:true,legacy:true,head:false});
  assert.equal(initial,"light");
  assert.equal(theme.getTheme(),"light");
  assert.equal(theme.setPreference("system").theme,"dark");
  assert.equal(doc.documentElement.dataset.theme,"dark");
  subscriber.media();
  assert.equal(theme.toggle().preference,"light");
  assert.throws(()=>theme.setPreference("unknown"),RangeError);
  assert.throws(()=>theme.subscribe(null),TypeError);
});

test("application routes keep the theme on the expected demonstration or LAN domain",async t=>{
  const {theme}=await start(t,{origin:"http://localhost:3000",saved:"dark"});
  for(const [hostname,domain] of [
    ["ai-guard.cloud.demo.ovpt.ai",".demo.ovpt.ai"],
    ["ai-guard.airgap.demo.ovpt.ai",".demo.ovpt.ai"],
    ["ai-guard-airgap.qa.k8s.home.arpa",".qa.k8s.home.arpa"],
    ["ai-guard.dev.k8s.home.arpa",".dev.k8s.home.arpa"],
    ["ai-guard.ovpt.test",".ovpt.test"],["localhost",null],["127.0.0.1",null],["",null],
  ]) assert.equal(theme.resolveCookieDomain(hostname),domain);
});

test("M338-AIG-C001 | a listener leaving during a theme change cannot silence the next component",async t=>{
  const {theme}=await start(t);
  const called=[];
  const leave=theme.subscribe(()=>{called.push("first");leave();});
  theme.subscribe(()=>called.push("second"));
  theme.toggle();
  assert.deepEqual(called,["first","second"]);
});

test("M338-AIG-C002 | unavailable preferences must preserve the system colour scheme at first paint",async t=>{
  let result;
  await assert.doesNotReject(async()=>{result=await start(t,{system:true,unavailable:true});});
  const {theme,initial}=result;
  assert.equal(initial,"dark");
  assert.equal(theme.getTheme(),"dark");
});
