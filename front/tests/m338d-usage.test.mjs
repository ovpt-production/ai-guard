import {test} from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {context,principal,catalogue,organization,tenantScope,uuid,secondUuid} from "./human-fixtures.mjs";

// Use the repository React DOM host. Expose toast observations, and adapt
// unloaded child controls without replacing the state machine under test.
const harness=new URL("./r2-view-harness.mjs",import.meta.url).href;
const override=registerHooks({load(url,c,next){
  const r=next(url,c);
  if(url!==harness)return r;
  const source=Buffer.from(r.source).toString()
    .replace("function ensureDomHost()","export function ensureDomHost()")
    .replace("const noopToast = {","export const noopToast = {info(){},")
    .replace("DropdownMenu: widget, Tabs: widget,","RadixSelect: wrapped('RadixSelect'), DropdownMenu: widget, Tabs: widget,")
    .replace("default: React, memo: (fn) => fn","default: React, lazy:()=>wrapped('LazyChild'), memo: (fn) => fn")
    .replace("get nodes() { return nodes; }","host, get nodes() { return nodes; }");
  return {...r,source};
}});
const {renderView,renderComponent,textOf,ensureDomHost,noopToast}=await import(harness);
override.deregister();
ensureDomHost();
globalThis.HTMLElement=document.body.constructor;
HTMLElement.prototype.scrollIntoView=()=>{};
window.location=new URL("https://example.invalid/");
const visit=(state,title,path)=>{window.location=new URL(path,window.location);};
window.history={pushState:visit,replaceState:visit};
function actions(t,ui){
  t.after(()=>ui.close());
  function get(id){const x=ui.get(id);assert.ok(x,"Expected control "+id);return x;}
  const click=id=>ui.do(()=>{const n=get(id);assert.notEqual(n.disabled,true,id);n.onClick();});
  const change=(id,value)=>ui.do(()=>get(id).onChange({target:{value,checked:!!value}}));
  const select=(id,value)=>ui.do(()=>get(id).onValueChange(value));
  return {ui,get,click,change,select};
}
const admin=()=>({...context("a".repeat(64),"administration"),
 capabilities:["read_metadata","read_tenant_metadata","manage_memberships","stop_session"],
 operations:catalogue({resources_read:organization,events_read_metadata:organization,
 workers_read:tenantScope,brokers_read:tenantScope,summary_read:tenantScope,quota_read:tenantScope,
 usage_read:tenantScope,memberships_read:organization,memberships_manage:["granted","organization","available"]})});
const marker=i=>"00000000-0000-4000-8000-"+String(i).padStart(12,"0");
const deferred=()=>Promise.withResolvers();
import {quotaBody,usagePage} from "./admin-fixtures.mjs";
import {HumanApiError} from "../src/human-api.ts";
const ctx=admin(),retry="usage-allocations-retry",next="usage-page-next",size="usage-page-size";
const allocation=(i,t)=>({attempt_id:marker(50+i),worker_id:marker(90+i),terminal_observation_id:marker(100+i),
 started_at:"2027-01-01T10:00:00Z",finished_at:"2027-01-01T10:00:0"+t+"Z",duration_ns:String(t*1e9),
 cpu_millicore_nanoseconds:String(t*1e12),memory_byte_nanoseconds:String(BigInt(t)*1073741824000000000n),method_version:1,billable:false,
 source:{authority_id:"office",runtime_kind:i===1?"podman":"docker",container_id:"synthetic",spec_hash:"a".repeat(64),provenance:"observed"}});
const first=()=>usagePage(ctx.id,{items:[allocation(1,2),allocation(2,1)],next_cursor:"next",has_more:true});
const second=()=>usagePage(ctx.id,{items:[allocation(3,3)]});
const nodes=root=>[root,...root.childNodes.flatMap(nodes)];
async function usage(t,{path="/usage",read,stubs={},props={}}={}){
 window.location=new URL(path,"https://example.invalid/");
 const calls=[],moves=[];
 const api={quota:async()=>quotaBody(ctx.id),usage:async(cursor,signal,limit,filter)=>{
  calls.push([cursor,limit,filter]);if(read)return read(cursor,calls.length);
  return cursor?second():first();
 },...stubs};
 const ui=await renderView("UsageView",{api,context:ctx,refreshSignal:0,onNavigationChange:x=>moves.push(x),...props},"fr");
 const elem=id=>nodes(ui.host).find(n=>n.getAttribute("data-testid")===id);
 return {...actions(t,ui),calls,moves,elem};
}
test("D • la réinitialisation d’un curseur expiré reprend la première page et conserve le nombre de lignes",async t=>{
 const {ui,get,click,calls}=await usage(t,{path:"/usage?limit=25",read:(cursor,n)=>{
  if(cursor&&n===2)throw new HumanApiError(400,"invalid_cursor","page expirée");return cursor?second():first();}});
 await click(next);get("usage-error-banner");await click("usage-expired-cursor-reset");
 assert.ok(!ui.get("usage-error-banner"));assert.equal(get(size).value,25);
 await click(next);assert.match(textOf(get("usage-page-indicator")),/2/);await click("usage-page-prev");
 assert.deepEqual(calls.map(x=>x.slice(0,2)),[[null,25],["next",25],[null,25],["next",25],[null,25]]);
});
test("D • changer la taille de page, aller et revenir puis trier les durées sur les lignes affichées",async t=>{
 const {ui,get,click,calls}=await usage(t);
 await ui.do(()=>get(size).onChange({currentTarget:{selectedIndex:1}}));assert.equal(get(size).value,10);
 await click(next);await click("usage-page-first");assert.deepEqual(calls.at(-1).slice(0,2),[null,10]);
 assert.equal(get("usage-page-prev")["aria-disabled"],true);
 const n=calls.length;await click("usage-page-prev");assert.equal(calls.length,n);
 const order=()=>ui.nodes.filter(x=>x["data-testid"]==="usage-worker-ref").map(n=>textOf(n));
 const initial=order();assert.equal(initial.length,2);
 await click("usage-btn-button");const one=order();await click("usage-btn-button");const two=order();
 assert.deepEqual(one,[...two].reverse());assert.notDeepEqual(one,two);assert.equal(calls.length,n);
});
test("D • pendant la reprise, conserver le bouton puis rendre le focus à la pagination en cas de perte du contrôle",async t=>{
 const gate=deferred();
 const {ui,get,click,elem}=await usage(t,{read:async(cursor,n)=>{if(n===1)throw new Error("temporarily unavailable");return gate.promise;}});
 const button=elem(retry);assert.ok(button);button.focus();const root=elem("usage-view");
 get("usage-view").onFocusCapture({target:button});get("usage-view").onBlurCapture({currentTarget:{contains:x=>x===button},relatedTarget:button});
 await click(retry);assert.equal(get(retry).loading,true);
 get("usage-view").onBlurCapture({currentTarget:root,relatedTarget:null});document.activeElement=document.body;
 await ui.do(()=>gate.resolve(first()));assert.ok(!ui.get(retry));
 assert.equal(document.activeElement===elem("usage-pagination-nav"),true);
});
test("D • les deux formats transmis au navigateur reprennent les critères appliqués et libèrent chacun leur URL temporaire",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});const files=[],requests=[],blobs=[],released=[];
 const create=document.createElement.bind(document);
 t.mock.method(document,"createElement",tag=>{const el=create(tag);if(tag==="a"){
  el.click=()=>files.push([el.download,el.href]);el.remove=()=>el.parentNode.removeChild(el);
 }return el;});
 t.mock.method(URL,"createObjectURL",blob=>{blobs.push(blob);return "blob:local"+blobs.length;});
 t.mock.method(URL,"revokeObjectURL",id=>released.push(id));
 const {ui,get,change,click,calls}=await usage(t,{stubs:{usageExport:async req=>{
  requests.push(req);return new Blob([req.format==="json"?"[]":"ligne\n"],{type:req.format==="json"?"application/json":"text/csv"});}}});
 await change("m321-usage-ws-filter"," équipe ");await change("m321-usage-trace-filter"," dossier ");
 await click("m321-usage-period-7d");assert.deepEqual(calls.at(-1)[2],{period:"7d",ws:"équipe",trace:"dossier"});
 await click("m321-usage-export-json");await click("m321-usage-export-csv");
 assert.deepEqual(requests,["json","csv"].map(format=>({period:"7d",ws:"équipe",trace:"dossier",format})));
 assert.deepEqual(files,[["ai-guard-usage-7d.json","blob:local1"],["ai-guard-usage-7d.csv","blob:local2"]]);
 assert.deepEqual(await Promise.all(blobs.map(b=>b.text())),["[]","ligne\n"]);assert.deepEqual(released,[]);
 await ui.do(()=>t.mock.timers.tick(1000));assert.deepEqual(released,["blob:local1","blob:local2"]);
});
test("M338-AIG-D029 • une demande d’export interrompue doit produire un retour visible",async t=>{
 const errors=[];let calls=0;
 t.mock.method(noopToast,"error",msg=>errors.push(msg));
 const {ui,get,click}=await usage(t,{stubs:{usageExport:async()=>{calls++;throw new Error("export indisponible");}}});
 const before=ui.text;await click("m321-usage-export-csv");
 assert.equal(calls,1);assert.equal(get("m321-usage-export-csv").loading,false);
 assert.ok(errors.length>0 || ui.nodes.some(x=>x.role==="alert") || ui.text!==before,"aucune alerte, notification ou variation de texte après le rejet");
});
