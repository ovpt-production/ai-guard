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
import {resource,worker} from "./human-fixtures.mjs";
import {HumanApiError} from "../src/human-api.ts";
const grant=["granted","own_and_shared","available"];
const targetId=marker(58);
const dialog="session-target-combobox",fast="m321-session-fast-launch-btn",again="sessions-btn-prepare-again",launch="session-launch-btn";
const area="session-instruction-input",send="session-send-instruction-btn";
const channel={profile:"broker_execution_owned_v2",protocol:"codex_app_server_v2",client_revision:"2026.12.1"};
const target=(id=targetId,extra={})=>({launch_target_id:id,revision:"5",display_name:"Atelier "+id.slice(-2),conversation:channel,...extra});
const active=(session_id,extra={})=>({session_id,input_epoch:1,status:"active",messages:[],expires_at:"2099-01-01T10:00:00Z",...extra});
const prep=(r,extra={})=>({version:1,operation_id:r.operation_id,launch_target_id:r.launch_target_id,target_revision:r.expected_target_revision,
 expires_at:r.expires_at,preparation_id:marker(51),input_hash:"a".repeat(64),audit_hash:"b".repeat(64),audit_seq:100,replayed:false,...extra});
const launched=(r,id=secondUuid)=>({version:1,operation_id:r.operation_id,preparation_operation_id:r.preparation_operation_id,
 preparation_id:marker(51),launch_target_id:r.launch_target_id,target_revision:r.expected_target_revision,
 launch_id:marker(52),session_id:id,status:"accepted",audit_hash:"c".repeat(64),audit_seq:101,replayed:false});
const saved=(r,n,status="acknowledged")=>({version:1,operation_id:r.operation_id,session_id:r.session_id,input_epoch:r.expected_input_epoch,
 message_id:marker(n),status,replayed:false,audit_seq:n,ack:status==="acknowledged"?{rpc_id:n,turn_id:"turn"+n}:null});
const persistent=(n,state="running")=>({session_id:marker(n),state,hardening:{cpus_millicores:250,memory_mb:512,pids_limit:128},
 image_ref:"example.invalid/work:"+n,container_name:"office"+n,workspace_volume:"volume"+n,
 created_at_ms:1798800000000,created_at:1798800000,exec_count:0,checkpoint_count:0});
const ws=(n,slug,ref=n+400)=>({workspace_id:marker(n),label:"Atelier "+n,generation:1,state:"RUNNING",
 ...(slug?{data_workspace_id:marker(ref),data_workspace_slug:slug}:{}),resources:{cpu_millicores:250,memory_mib:512,storage_gib:3,pids_limit:128}});
async function sessions(t,{stubs={},mode="personal",ops={},props={},lang="fr",path="/sessions"}={}){
 window.location=new URL(path,"https://example.invalid/");
 const nav=[],notices=[],reads=[],prepared=[],started=[],sent=[];
 for(const category of ["success","info","error"])t.mock.method(noopToast,category,(message)=>notices.push([category,message]));
 const ctx={...context("ctx",mode),operations:catalogue({resources_read:grant,events_read_metadata:grant,
  session_launch_prepare:grant,session_launch:grant,session_message_send:grant,...ops})};
 const api={
  resources:async cursor=>{reads.push(cursor);return {items:[resource(uuid)],next_cursor:null};},
  listPersistentWorkspaces:async()=>[],workers:async()=>({items:[]}),
  sessionTargets:async()=>({items:[target()],next_cursor:null}),sessionConversation:async id=>active(id),
  sessionPrepare:async r=>{prepared.push(r);return prep(r);},
  sessionLaunch:async r=>{started.push(r);return launched(r);},
  sessionMessageSend:async r=>{sent.push(r);return saved(r,100+sent.length);},
  ...stubs,
 };
 const ui=await renderView("SessionsView",{api,context:ctx,capabilities:{features:{
   persistent_sessions_enabled:!!(api.persistentSessions||api.persistentSessionPages),aifm_mode2_enabled:true}},
  principal,refreshSignal:0,onSwitchContexts:()=>nav.push("chooser"),onNavigate:destination=>nav.push(destination),...props},lang);
 const a=actions(t,ui);await ui.do();
 return {...a,api,reads,nav,notices,prepared,started,sent,choose:(id=targetId)=>ui.do(()=>a.get(dialog).onChange(id))};
}
import {sessionPrepareBody,sessionLaunchBody,preparationExpired} from "../src/session-launch-model.ts";
test("D • lancement rapide avec conversation, reçu de préparation relié au lancement et apparition retardée de la session",async t=>{
 let visible=false,refreshes=0;
 const {ui,get,click,api,choose,prepared,started,notices}=await sessions(t,{stubs:{
  resources:async()=>{refreshes++;return {items:visible?[resource(uuid),resource(secondUuid)]:[resource(uuid)]};}}});
 assert.equal(get(fast).disabled,true);await choose();
 const toggle="sessions-switch-conv-v2-switch";
 await ui.do(()=>get(toggle).onCheckedChange(true));assert.equal(get(toggle).checked,true);
 await click(fast);assert.equal(prepared.length,1);assert.equal(started.length,1);
 const first=JSON.parse(sessionPrepareBody(prepared[0])),second=JSON.parse(sessionLaunchBody(started[0]));
 assert.equal(second.preparation_operation_id,first.operation_id);assert.notEqual(first.operation_id,second.operation_id);
 assert.equal(first.launch_target_id,targetId);assert.deepEqual(first.conversation,channel);
 assert.equal(second.preparation_input_hash,"a".repeat(64));assert.equal(second.expected_target_revision,5);
 assert.match(notices.at(-1)[1],/accepté/i);
 get("session-pending-launch-notice");assert.equal(window.location.searchParams.get("session"),secondUuid);
 visible=true;await click("sessions-btn-refresh-5");assert.ok(!ui.get("session-pending-launch-notice"));
 assert.equal(get("sessions-btn-button-item-2-1")["aria-pressed"],true);
 await click(again);get(fast);assert.ok(!ui.get(launch));
 const initial=refreshes;await click("sessions-btn-refresh-4");assert.equal(refreshes,initial+1);assert.equal(prepared.length,1);
});
test("D • une préparation perdue reprend la même opération et le même délai, puis une réponse de lancement perdue se réconcilie",async t=>{
 const p=[],l=[];
 const {ui,get,click,choose}=await sessions(t,{stubs:{
   sessionPrepare:async r=>{p.push(r);if(p.length===1)throw new Error("interrupted");return prep(r);},
   sessionLaunch:async r=>{l.push(r);if(l.length===1)throw new Error("interrupted");return launched(r);}
 }});
 await choose();await click(fast);assert.equal(p.length,1);assert.equal(l.length,0);
 await click(fast);assert.equal(p.length,2);assert.deepEqual(p[0],p[1]);assert.equal(l.length,1);
 get("session-launch-reconcile-badge");assert.equal(get(again).disabled,true);
 await click(launch);assert.equal(l.length,2);assert.deepEqual(l[0],l[1]);
 assert.ok(!ui.get("session-launch-reconcile-badge"));assert.equal(get(again).disabled,false);
});
test("D • conflit de préparation, correction de révision manuelle et lancement avec une opération neuve",async t=>{
 const p=[];
 const {ui,get,change,click,choose,started}=await sessions(t,{stubs:{sessionPrepare:async r=>{
  p.push(r);if(p.length===1)throw new HumanApiError(409,"revision_conflict","révision obsolète");return prep(r);}}});
 await choose();await click(fast);assert.equal(started.length,0);assert.match(ui.text,/révision obsolète/);
 await click("session-advanced-toggle");await change("session-manual-target-input",targetId);
 await change("session-manual-revision-input","abc");assert.equal(get(fast).disabled,true);get("manual-revision-error");
 await change("session-manual-revision-input","6");await click(fast);
 assert.equal(p.length,2);assert.notEqual(p[0].operation_id,p[1].operation_id);
 assert.equal(p[1].expected_target_revision,6n);assert.equal(started[0].expected_target_revision,6n);
});
test("D • sélection des cibles et pagination indépendante des sessions, puis consultation du journal de la session voulue",async t=>{
 const targets=[],pages=[];
 const {ui,get,choose,click,nav}=await sessions(t,{stubs:{
  sessionTargets:async cursor=>{targets.push(cursor);return cursor?{items:[target(marker(59))],next_cursor:null}:{items:[target()],next_cursor:"next"};},
  resources:async cursor=>{pages.push(cursor);return cursor?{items:[resource(secondUuid)],next_cursor:null}:{items:[resource(uuid)],next_cursor:"plus"};}
 }});
 await click("session-targets-more");assert.equal(get(dialog).options.length,2);
 await choose(marker(59));assert.equal(get(dialog).value,marker(59));
 await click("sessions-resources-next");assert.equal(window.location.searchParams.get("session"),secondUuid);
 await click("session-channel-journal-btn");assert.equal(nav.at(-1),"/audit?rk=session&rid="+secondUuid);
 await click("sessions-resources-prev");assert.equal(window.location.searchParams.get("session"),uuid);
 assert.deepEqual(pages,[null,"plus",null]);assert.deepEqual(targets,[null,"next"]);
});
test("D • relire un canal indisponible puis expiré, reprendre le brouillon et le séparer entre deux sessions",async t=>{
 const calls=[];
 const {ui,get,change,click}=await sessions(t,{stubs:{resources:async()=>({items:[resource(uuid),resource(secondUuid)]}),
  sessionConversation:async id=>{calls.push(id);if(calls.length===1)throw new Error("interrompu");
   return calls.length===2?active(id,{expires_at:"2001-01-01T00:00:00Z"}):active(id);}}});
 get("session-conv-error");await click("sessions-btn-retry-4");get("session-conv-expired-notice");assert.equal(get(area).disabled,true);
 await click("session-conv-expired-reread-btn");assert.equal(get(area).disabled,false);
 await change(area,"Premier brouillon");await click("sessions-btn-button-item-2-1");assert.equal(get(area).value,"");
 await change(area,"Deuxième brouillon");await click("sessions-btn-button-item-2-0");assert.equal(get(area).value,"Premier brouillon");
 await click("session-conv-refresh-btn");assert.equal(get(area).value,"Premier brouillon");
 assert.deepEqual(calls,[uuid,uuid,uuid,secondUuid,uuid,uuid]);
});
test("D • envoi interrompu, rejeu, révision du reçu et relecture sans second envoi métier",async t=>{
 const messages=[],reads=[];let receipt;
 const {ui,get,click,change}=await sessions(t,{stubs:{
  sessionMessageSend:async r=>{messages.push(r);if(messages.length===1)throw new Error("interrupted");
   receipt=saved(r,303,"queued");return receipt;},
  sessionMessageReceipt:async id=>{reads.push(id);if(reads.length===1)throw new Error("lecture interrompue");
   return {...receipt,status:"transmitted"};}
 }});
 await change(area,"Décrire le document");await click(send);assert.equal(get(area).value,"Décrire le document");
 await click(send);assert.deepEqual(messages[0],messages[1]);assert.equal(get(area).value,"");
 assert.equal(textOf(get("sessions-badge-2")),"queued");await click("session-message-reread-btn");assert.match(ui.text,/lecture interrompue/);
 await click("session-message-reread-btn");assert.equal(textOf(get("sessions-badge-2")),"transmitted");
 assert.deepEqual(reads,[receipt.operation_id,receipt.operation_id]);assert.equal(messages.length,2);
});
test("M338-AIG-D011 • le lancement rapide doit vérifier le délai du reçu avant la première confirmation, comme le lancement en deux temps",async t=>{
 let expired,clock=Date.now();
 t.mock.method(Date,"now",()=>clock);
 const {get,choose,click,started}=await sessions(t,{stubs:{sessionPrepare:async r=>{
  expired=prep(r);clock=Date.parse(r.expires_at)+1;return expired;
 }}});
 await choose();await click("session-prepare-btn");assert.equal(get(launch).disabled,true);
 assert.equal(preparationExpired(expired,Date.now()),true);get("session-prepare-expired-notice");
 await click(again);await click(fast);assert.equal(preparationExpired(expired,Date.now()),true);
 assert.equal(started.length,0);
});
test("M338-AIG-D012 • une lecture tardive du reçu du message A ne doit pas remplacer le reçu plus récent du message B",async t=>{
 const old=deferred(),reads=[];
 const {ui,get,click,change,sent}=await sessions(t,{stubs:{sessionMessageReceipt:async id=>{reads.push(id);return old.promise;}}});
 const lastId=()=>get("sessions-disclosure-3").entries[1].value;
 await change(area,"Décrire la page 1");await click(send);assert.equal(lastId(),marker(101));
 await click("session-message-reread-btn");assert.equal(get("session-message-reread-btn").loading,true);
 await change(area,"Décrire la page 2");await click(send);assert.equal(lastId(),marker(102));
 assert.deepEqual(reads,[sent[0].operation_id]);assert.equal(sent.length,2);
 await ui.do(()=>old.resolve(saved(sent[0],101)));assert.equal(lastId(),marker(102));
});
test("D • un envoi réellement en attente relance la lecture visible après 4 secondes puis cesse sous budget suspendu",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});
 const reads=[];
 const {ui,api,get,change,click}=await sessions(t,{stubs:{
  sessionConversation:async id=>{reads.push(id);return active(id);},
  sessionMessageSend:async r=>saved(r,500,"queued")
 }});
 await change(area,"Décrire le document");await click(send);get("session-message-receipt-status");
 const n=reads.length;
 await ui.do(()=>t.mock.timers.tick(3999));assert.equal(reads.length,n);
 await ui.do(()=>t.mock.timers.tick(1));assert.equal(reads.length,n+1);
 api.readBudgetStopped=true;await ui.do(()=>t.mock.timers.tick(8000));assert.equal(reads.length,n+1);
 api.readBudgetStopped=false;await click("session-conv-refresh-btn");assert.equal(reads.length,n+2);
 document.visibilityState="hidden";
 try{await ui.do(()=>t.mock.timers.tick(4000));assert.equal(reads.length,n+2);}
 finally{document.visibilityState="visible";}
});
const resume=id=>prep({operation_id:id,launch_target_id:marker(70),expected_target_revision:12n,expires_at:"2099-01-01T10:00:00Z"});
test("D • saisir la référence à reprendre, corriger une erreur et ouvrir la préparation existante sans en créer une autre",async t=>{
 const reads=[];
 const {ui,get,click,change,prepared,started}=await sessions(t,{stubs:{sessionPreparation:async id=>{reads.push(id);return resume(id);}}});
 const advanced="session-advanced-toggle",field="session-resume-op-input",load="session-resume-prep-btn";
 assert.equal(get(advanced)["aria-expanded"],false);await click(advanced);assert.equal(get(advanced)["aria-expanded"],true);
 await change(field,"incomplet");await click(load);get("session-resume-prep-error");assert.deepEqual(reads,[]);
 await change(field,marker(80));await click(load);assert.deepEqual(reads,[marker(80)]);assert.deepEqual(prepared,[]);
 await click(launch);assert.equal(started[0].preparation_operation_id,marker(80));assert.equal(started[0].launch_target_id,marker(70));
 assert.equal(started[0].expected_target_revision,12n);
});
test("M338-AIG-D026 • l’ancienne réponse de reprise ne doit pas réactiver une autre confirmation après un lancement rapide validé",async t=>{
 const hold=deferred();
 const {ui,get,click,change,choose,started}=await sessions(t,{stubs:{sessionPreparation:async()=>hold.promise}});
 await choose();await click("session-advanced-toggle");await change("session-resume-op-input",marker(80));
 await click("session-resume-prep-btn");assert.equal(get("session-resume-prep-btn").loading,true);
 if(get(fast).disabled||get(fast).loading){await ui.do(()=>hold.resolve(resume(marker(80))));assert.equal(started.length,0);return;}
 await click(fast);assert.equal(started[0].launch_target_id,targetId);get("session-pending-launch-notice");assert.ok(!ui.get(launch));
 await ui.do(()=>hold.resolve(resume(marker(80))));
 assert.ok(!ui.get(launch),"la reprise antérieure a réintroduit une autre confirmation");
});
