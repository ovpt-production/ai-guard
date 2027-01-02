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
import {persistentSessionCreateBody} from "../src/persistent-sessions-model.ts";
const dialogId="persistent-session-wizard",close=dialogId+"-btn-close",back=dialogId+"-btn-back";
const quick="m321-ps-wizard-quick-launch",next="ps-wizard-next-btn",start="ps-wizard-launch-btn",image="ps-wizard-image-combobox";
const option=name=>"ps-wizard-"+name+"-select";
const images=(...names)=>({catalog:{worker_images:names.map(label=>({label,image:"example.invalid/"+label+":1",source:"configured"})),
 ai_providers:[{id:"office",label_fr:"Atelier",label_en:"Office",models:["gpt-6-luna"],auth_mode:"local"}]}});
const wizard=async(t,options={})=>{
 const requests=[],launched=[],closed=[];
 const api={createPersistentSession:async request=>{
  const body=JSON.parse(persistentSessionCreateBody(request));requests.push(body);
  if(options.create)return await options.create(body);
  return {...persistent(59),image_ref:body.image_ref,hardening:body.hardening};
 }};
 const ui=await renderComponent("components","PersistentSessionWizardModal",{open:true,api,capabilities:options.caps??null,
   onLaunched:x=>launched.push(x),onClose:()=>closed.push(true)},options.lang??"fr");
 const a=actions(t,ui);
 return {...a,requests,launched,closed,choose:name=>ui.do(()=>a.get(image).onChange(name))};
};
test("D • image personnalisée et correction de la saisie, valeurs des trois plafonds et des deux durées jusqu’au reçu",async t=>{
 const {ui,get,click,select,choose,requests,launched,closed}=await wizard(t,{caps:images("alpha","beta")});
 assert.equal(get(image).value,"example.invalid/alpha:1");
 for(const bad of ["","image avec espaces","x".repeat(257),"-image"]){
  await choose(bad);assert.equal(get(quick).disabled,true);assert.equal(get(next).disabled,true);
  if(bad)get("ps-wizard-image-error");
 }
 await choose("example.invalid/beta:1");await select(option("ttl"),"14400");await select(option("idle"),"1800");
 await click(next);get("ps-wizard-step-2");await select(option("cpu"),"2000");await select(option("ram"),"1024");
 await select(option("pids"),"256");await click(back);assert.equal(get(option("ttl")).value,"14400");
 await ui.locale("en");await click(next);assert.equal(get(option("ram")).value,"1024");await click(start);
 const r=requests[0];assert.deepEqual([r.image_ref,r.absolute_ttl_secs,r.idle_timeout_secs],["example.invalid/beta:1",14400,1800]);
 assert.deepEqual([r.hardening.cpus_millicores,r.hardening.memory_mb,r.hardening.pids_limit],[2000,1024,256]);
 assert.equal(launched[0].session_id,marker(59));assert.match(textOf(get("ps-wizard-step-3")),/beta:1/);
 await click(close);assert.equal(closed.length,1);
});
test("D • annuler puis rouvrir, vérifier les durées, une seule requête rapide et le verrou visuel jusqu’au reçu",async t=>{
 const hold=deferred();
 const {ui,get,select,choose,click,requests,launched,closed}=await wizard(t,{create:()=>hold.promise});
 await select(option("ttl"),"14400");await choose("draft:1");await ui.do(()=>get(dialogId).onClose());
 assert.equal(closed.length,1);await ui.change({open:false});await ui.change({open:true});
 assert.notEqual(get(image).value,"draft:1");assert.equal(get(option("ttl")).value,"3600");
 await ui.do(()=>{const submit=get(quick).onClick;submit();submit();});
 assert.equal(requests.length,1);assert.equal(get(close).disabled,true);assert.equal(get(dialogId).busy,true);
 await ui.do(()=>hold.resolve(persistent(60)));assert.equal(launched[0].session_id,marker(60));assert.equal(get(dialogId).busy,false);
 assert.equal(get(close).disabled,false);get("ps-wizard-step-3");
});
test("D • un échec depuis l’étape de capacité s’affiche immédiatement, puis la reprise aboutit une seule fois",async t=>{
 let n=0;
 const {ui,get,click,launched}=await wizard(t,{create:async()=>{if(++n===1)throw new Error("interruption de lecture");return persistent(61);}});
 await click(next);await click(start);assert.equal(get("ps-wizard-inline-error").role,"alert");
 assert.equal(launched.length,0);await click(start);get("ps-wizard-step-3");assert.equal(launched.length,1);assert.ok(!ui.get("ps-wizard-inline-error"));
});
test("D • conserver un nouveau brouillon pendant la réponse de la commande précédente et limiter la sortie à la session concernée",async t=>{
 const work=deferred(),calls=[];
 const {ui,get,click,change,notices}=await sessions(t,{stubs:{persistentSessions:async()=>[persistent(11),persistent(12)],
  execPersistentSession:async(id,args)=>{calls.push([id,args]);return work.promise;}}});
 const field="ps-exec-input",submit="ps-exec-submit";
 await change(field,'rapport "page 1');await click(submit);get("ps-exec-error");assert.deepEqual(calls,[]);
 await change(field,'rapport "page 1"');await click(submit);assert.deepEqual(calls,[[marker(11),["rapport","page 1"]]]);
 await change(field,"suite");await click("sessions-btn-button-item-"+marker(12));assert.equal(get(field).value,"");
 await change(field,"deuxième");
 await ui.do(()=>work.resolve({session_id:marker(11),exec_seq:4,duration_ms:53,exit_code:0,stdout:"page 1",stderr:"",stdout_truncated:true,stderr_truncated:false}));
 assert.equal(get(field).value,"deuxième");assert.ok(!ui.get("ps-last-exec-panel"));assert.equal(notices.at(-1)[0],"info");
 await click("sessions-btn-button-item-"+marker(11));assert.equal(get(field).value,"suite");get("sessions-status-incomplete-standard");
 assert.match(textOf(get("ps-last-exec-panel")),/page 1/);
});
test("D • le reçu de sauvegarde d’une session reste distinct lorsqu’une autre session est sélectionnée",async t=>{
 const ids=[];
 const {ui,get,click}=await sessions(t,{stubs:{persistentSessions:async()=>[persistent(11),persistent(12)],
  checkpointPersistentSession:async id=>{ids.push(id);return {version:1,session_id:id,checkpoint_id:marker(900),size_bytes:317,created_at_ms:1798800000000};}}});
 await click("ps-checkpoint-btn");assert.deepEqual(ids,[marker(11)]);
 assert.match(textOf(get("ps-last-checkpoint-panel")),/317/);
 await click("sessions-btn-button-item-"+marker(12));assert.ok(!ui.get("ps-last-checkpoint-panel"));
 await click("sessions-btn-button-item-"+marker(11));get("ps-last-checkpoint-panel");
});
test("M338-AIG-D017 • l’échec du lancement rapide doit être visible à l’étape où le geste a eu lieu",async t=>{
 const {ui,get,click,requests,launched}=await wizard(t,{create:async()=>{throw new Error("création interrompue");}});
 await click(quick);assert.equal(requests.length,1);assert.equal(launched.length,0);
 const visible=ui.nodes.some(x=>x.role==="alert");
 if(!visible){await click(next);assert.equal(get("ps-wizard-inline-error").role,"alert");}
 assert.equal(visible,true);
});
test("M338-AIG-D018 • une image ajoutée au catalogue ne doit pas réinitialiser une configuration en cours toujours valide",async t=>{
 const {ui,get,click,select,choose}=await wizard(t,{caps:images("alpha","beta")});
 await choose("example.invalid/beta:1");await select(option("ttl"),"14400");await click(next);
 await select(option("cpu"),"2000");await ui.change({capabilities:images("beta","alpha")});
 assert.equal(get(option("cpu")).value,"2000");
 await ui.change({capabilities:images("alpha","beta","gamma")});
 assert.deepEqual([!!ui.get("ps-wizard-step-2"),ui.get(option("cpu"))?.value],[true,"2000"]);
});
