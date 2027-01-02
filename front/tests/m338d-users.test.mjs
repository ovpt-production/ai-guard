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
import {membership,membershipPage} from "./admin-fixtures.mjs";
import {HumanApiError} from "../src/human-api.ts";
const input="users-search-input",preview="m321-idp-preview-result",group="m321-idp-group-input",readGroup="m321-idp-preview-btn";
const page=(id,cursor)=>membershipPage(id,cursor?{items:[membership({display_name:"Bérénice",membership_id:marker(4)})]}:
 {items:[membership({display_name:"Benoît"})],next_cursor:"second-page",has_more:true});
let idx=0;
async function directory(t,{path="/users",read,project,locale="fr"}={}){
 window.location=new URL(path,"https://example.invalid/");
 const ctx={...admin(),id:marker(100+(++idx))},calls=[];
 const api={memberships:async (cursor,signal,query)=>{
  calls.push([cursor,query]);return read?read(cursor,query,calls.length,signal):page(ctx.id,cursor);
 },suiteIdpMappingPreview:project};
 const ui=await renderView("UsersView",{api,context:ctx,refreshSignal:0},locale);
 return {...actions(t,ui),calls};
}
test("D • un filtre de page local et une recherche globale au clavier ont des URL et des effets réseau distincts",async t=>{
 const {ui,get,click,change,calls}=await directory(t,{path:"/users?lang=fr"});
 await change(input,"Benoît");
 assert.equal(window.location.searchParams.get("filter"),"Benoît");
 const key=async key=>{let prevented=false;
  await ui.do(()=>get(input).onKeyDown({key,preventDefault(){prevented=true;}}));return prevented;};
 assert.equal(await key("Tab"),false);
 await change(input,"a".repeat(65));assert.equal(await key("Enter"),false);
 get("users-search-hint");assert.equal(calls.length,1);
 await change(input,"  Benoît  ");assert.equal(await key("Enter"),true);
 assert.equal(window.location.searchParams.get("q"),"Benoît");assert.equal(window.location.searchParams.get("filter"),null);
 assert.deepEqual(calls,[[null,""],[null,"Benoît"]]);
 await click("users-btn-clear-search");assert.equal(get(input).value,"");assert.equal(window.location.search,"?lang=fr");
 assert.deepEqual(calls.at(-1),[null,""]);
 await click("users-edit-btn");assert.match(get("users-dialog-edit-membership").title,/Benoît/);
 await ui.do(()=>get("users-dialog-edit-membership").onClose());assert.equal(get("users-dialog-edit-membership").open,false);
});
test("D • pagination et retour au premier résultat, absence sur la page courante et suppression du filtre actif",async t=>{
 const {ui,get,click,change,calls}=await directory(t,{locale:"en"});
 await click("users-next-page");assert.match(ui.text,/Bérénice/);
 assert.equal(window.location.search,"");assert.match(textOf(get("users-page-indicator")),/2/);
 await click("users-prev-page");assert.match(ui.text,/Benoît/);assert.ok(!ui.get("users-prev-page"));
 await click("users-next-page");await change(input,"Benoît");get("users-empty-no-match-on-this-page");
 await click("users-btn-usage-first-page");assert.match(ui.text,/Benoît/);assert.equal(get(input).value,"Benoît");
 await click("users-filter-inactive");assert.equal(get("users-filter-inactive")["aria-pressed"],true);
 await click("users-btn-reset-filters");assert.equal(get(input).value,"");assert.equal(get("users-filter-all")["aria-pressed"],true);
 assert.equal(window.location.search,"");assert.deepEqual(calls.map(x=>x[0]),[null,"second-page",null,"second-page",null]);
});
test("D • après une erreur de chargement puis expiration du curseur, la relance conserve le terme du lien initial",async t=>{
 const {ui,get,click,calls}=await directory(t,{path:"/users?q=Beno%C3%AEt&status=active",read:(cursor,q,n)=>{
  if(n===1)throw new Error("interrupted");if(cursor)throw new HumanApiError(400,"invalid_cursor","page expired");
  return page(marker(103),cursor);
 }});
 await click("users-btn-retry");assert.match(ui.text,/Benoît/);await click("users-next-page");
 get("users-expired-cursor-notice");await click("users-expired-cursor-reset");
 assert.ok(!ui.get("users-expired-cursor-notice"));assert.equal(get("users-filter-active")["aria-pressed"],true);
 assert.deepEqual(calls,[[null,"Benoît"],[null,"Benoît"],["second-page","Benoît"],[null,"Benoît"]]);
});
test("D • deux recherches en vol, la deuxième remplace les résultats de la première, même si celle-ci aboutit après",async t=>{
 const old=deferred();let signal;
 const {ui,click,change}=await directory(t,{read:(cursor,q,n,s)=>{
  if(q==="Benoît"){signal=s;return old.promise;}
  return page(marker(104),q==="Bérénice"?"second-page":null);
 }});
 await change(input,"Benoît");await click("users-server-search-btn");
 assert.equal(signal.aborted,false);
 await change(input,"");assert.equal(signal.aborted,true);
 await change(input,"Bérénice");await click("users-server-search-btn");assert.match(ui.text,/Bérénice/);
 await ui.do(()=>old.resolve(page(marker(104),null)));assert.match(ui.text,/Bérénice/);assert.doesNotMatch(ui.text,/Benoît/);
});
const projection=name=>({suite_projections:[{app:"scribe",effective_role:"reader",scope:name}]});
test("D • prévisualiser deux groupes synthétiques et conserver le retour d’erreur lors d’une lecture interrompue",async t=>{
 const calls=[],notices=[];
 t.mock.method(noopToast,"error",msg=>notices.push(msg));
 const {ui,get,click,change}=await directory(t,{project:async body=>{
  calls.push(body.group);if(calls.length===1)throw new Error("aperçu indisponible");
  return projection(body.group);
 }});
 await change(group," Équipe A ");await click(readGroup);assert.deepEqual(notices,["aperçu indisponible"]);
 assert.ok(!ui.get(preview));await click(readGroup);assert.match(textOf(get(preview)),/Équipe A/);
 await change(group,"Équipe B");await click(readGroup);assert.match(textOf(get(preview)),/Équipe B/);
 assert.doesNotMatch(textOf(get(preview)),/Équipe A/);assert.deepEqual(calls,["Équipe A","Équipe A","Équipe B"]);
});
test("M338-AIG-D007 • l’aperçu en attente ne doit pas afficher le résultat du précédent groupe sous la nouvelle saisie",async t=>{
 const pending=deferred();const calls=[];
 const {ui,get,click,change}=await directory(t,{project:async body=>{calls.push(body.group);return pending.promise;}});
 await change(group,"Équipe A");await click(readGroup);assert.equal(get(readGroup).loading,true);
 assert.notEqual(get(group).disabled,true);await change(group,"Équipe B");assert.deepEqual(calls,["Équipe A"]);
 await ui.do(()=>pending.resolve(projection("Dossier A")));assert.equal(get(group).value,"Équipe B");
 assert.doesNotMatch(textOf(ui.get(preview)),/Dossier A/);
});
