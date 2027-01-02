import {test} from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {buildLocaleCookieHeader} from "../src/i18n/ovptLocaleCookie.ts";
import {readStoredLocale} from "../src/router.ts";
import {setImmediate} from "node:timers/promises";
const require=createRequire(import.meta.url);
const script=require.resolve("../../src/api/ui_proxy/launch.js");

async function display(t,{pref="",hash="",system=false,delayed=false,stored=null}={}){
  const element=()=>({attrs:{},classList:{add(){}},getAttribute(k){return this.attrs[k]??null;},
    setAttribute(k,v){this.attrs[k]=v;},removeAttribute(k){delete this.attrs[k];},
    querySelector:()=>({}),querySelectorAll:()=>[]});
  const nodes=new Map();
  const byId=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id);};
  const root=element();
  root.setAttribute("lang","fr");
  const steps=["checking","pod_starting","workspace_mounting","ui_booting","exchanging"].map(name=>{
    const el=element();el.setAttribute("data-step",name);return el;
  });
  const card=byId("launch-card");
  card.querySelectorAll=()=>steps;
  const events=new Map();
  const media={matches:system,addEventListener:(name,fn)=>events.set(name,fn)};
  const document={documentElement:root,readyState:delayed?"loading":"complete",cookie:pref,
    getElementById:byId,querySelector:()=>null,head:{appendChild(){}},createElement:element,
    addEventListener:(name,fn)=>events.set(name,fn)};
  const window={location:new URL("https://ws-ai-guard.cloud.demo.ovpt.ai/launch"+hash),
    matchMedia:()=>media,localStorage:{getItem:()=>stored}, history:{replaceState(){}}};
  let calls=0;
  t.mock.method(globalThis,"fetch",async()=>{calls++;throw new Error("no request expected");});
  Object.assign(globalThis,{document,window});
  t.after(()=>{delete globalThis.document;delete globalThis.window;delete require.cache[script];});
  delete require.cache[script];
  require(script);
  if(delayed)await events.get("DOMContentLoaded")();
  await setImmediate();
  assert.equal(calls,0);
  assert.equal(card.getAttribute("data-stage"),"error");
  assert.equal(steps[0].getAttribute("data-status"),"error");
  assert.equal(byId("launch-error").hidden,false);
  assert.ok(byId("launch-error-detail").textContent.length>0);
  return {root,byId,media,events};
}
test("a missing workspace displays the localised error, name and current display preference",async t=>{
  const {root,byId,media,events}=await display(t,{hash:"#lang=en-GB&label=%C3%89quipe+Sud&theme=system",system:true,delayed:true});
  assert.equal(root.getAttribute("lang"),"en");
  assert.ok(byId("launch-workspace-context").textContent.includes("Équipe Sud"));
  assert.equal(root.getAttribute("data-theme"),"dark");
  media.matches=false;
  events.get("change")();
  assert.equal(root.getAttribute("data-theme"),"light");
});
test("M338-AIG-C010 | workspace launch must consume the suite locale shared by the dashboard",async t=>{
  const pref=buildLocaleCookieHeader("en",{hostname:"ai-guard.cloud.demo.ovpt.ai",protocol:"https:"}).split(";")[0];
  assert.equal(readStoredLocale("fr",{cookie:pref,storage:null}),"en");
  const {root}=await display(t,{pref,stored:"dark"});
  assert.equal(root.getAttribute("data-theme"),"dark");
  assert.equal(root.getAttribute("lang"),"en");
});
