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
const ws=(n,slug,ref=n+400)=>({workspace_id:marker(n),label:"Atelier "+n,generation:1,updated_at:1798800000,owner_display_name:"Office",state:"RUNNING",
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
const family=id=>"sessions-family-tab-"+id,ps=n=>"sessions-btn-button-item-"+marker(n);
const drawer="ps-inspection-drawer",inspection="pw-inspection-drawer";
const role={session_launch_prepare:[],session_launch:[]};
function browser(t){
 const events=new EventTarget();
 t.mock.method(window,"addEventListener",events.addEventListener.bind(events));
 t.mock.method(window,"removeEventListener",events.removeEventListener.bind(events));
 return (ui,path)=>ui.do(()=>{visit(null,"",path);events.dispatchEvent(new Event("popstate"));});
}
test("D • familles éphémères, accès aux demandes, confirmation métier simulée et reprise du chargement distant",async t=>{
 let n=0;const requests=[];
 const {ui,get,nav,click,notices}=await sessions(t,{mode:"administration",ops:{...role,launch_approve:["granted","organization","available"]},
  stubs:{listEphemeralSandboxes:async()=>({enabled:++n>1,items:[]}),decideApproval:async(id,body)=>{
   requests.push([id,body.decision]);if(requests.length===1)throw new Error("demande déjà traitée");return {};
  }}});
 const panel=()=>ui.nodes.find(x=>x.onNavigateApprovals);
 get("sessions-empty-ephemeral-environments");await click("sessions-btn-refresh");
 assert.equal(n,2);assert.ok(!ui.get("sessions-empty-ephemeral-environments"));
 await ui.do(()=>panel().onRefresh());assert.equal(n,3);
 await ui.do(()=>panel().onNavigateApprovals());
 await ui.do(()=>panel().onNavigateApprovals({dataWorkspaceId:marker(50),approvalRequestId:marker(60)}));
 assert.deepEqual(nav,["approvals","/approvals?workspace="+marker(50)+"&inspect="+marker(60)]);
 await ui.do(()=>panel().onInlineApprove(marker(60)));assert.equal(n,3);
 await ui.do(()=>panel().onInlineApprove(marker(61)));assert.equal(n,4);
 assert.deepEqual(requests,[[marker(60),"approve"],[marker(61),"approve"]]);
 assert.deepEqual(notices.map(x=>x[0]),["error","success"]);
});
test("D • en administration, basculer du premier écran vide aux sessions isolées puis au journal du onzième agent",async t=>{
 const rows=Array.from({length:11},(_,n)=>worker({worker_id:marker(800+n),session_id:marker(900+n)}));
 const {ui,get,click,nav}=await sessions(t,{mode:"administration",ops:{...role,workers_read:tenantScope},
  stubs:{persistentSessions:async()=>[],workers:async()=>({items:rows,has_more:true})}});
 await click("sessions-header-switch-context-btn");
 await click(family("isolated"));assert.equal(get(family("isolated"))["aria-pressed"],true);
 await click("sessions-btn-choose-a-workspace");await click(family("nominative"));
 assert.equal(window.location.searchParams.get("subtab"),"nominative");
 await click("session-prepare-switch-context-btn");await click("sessions-btn-choose-a-workspace-2");
 const id="worker-journal-btn-"+marker(810);
 assert.ok(!ui.get(id));await click("sessions-workers-expand-btn");await click(id);
 await click("sessions-workers-open-supervision-btn");await click("sessions-workers-expand-btn");assert.ok(!ui.get(id));
 assert.deepEqual(nav,["chooser","chooser","chooser","chooser","/audit?rk=session&rid="+marker(910),"supervision"]);
});
test("D • famille nominative vide, déplier puis refermer et conserver la commande de changement de contexte",async t=>{
 const {ui,get,click,nav}=await sessions(t,{mode:"administration",ops:role,path:"/sessions?subtab=nominative",stubs:{
  resources:async()=>({items:[],next_cursor:null})}});
 const button="sessions-personal-launch-toggle";
 assert.equal(get(button)["aria-expanded"],false);await click(button);get("sessions-personal-launch-content");
 await click("sessions-switch-personal-btn");assert.deepEqual(nav,["chooser"]);await click(button);assert.ok(!ui.get("sessions-personal-launch-content"));
});
test("D • assistant de session isolée, état vide, annulation et sélection après création simulée",async t=>{
 let rows=[];
 const {ui,get,click,reads}=await sessions(t,{stubs:{persistentSessions:async()=>rows}});
 const wizard=()=>ui.nodes.find(x=>x.onLaunched);
 await click("ps-open-wizard-btn");assert.equal(wizard().open,true);
 await ui.do(()=>wizard().onClose());assert.equal(wizard().open,false);
 await click("sessions-btn-new-persistent-session-2");assert.equal(wizard().open,true);
 rows=[persistent(10),persistent(11)];await ui.do(()=>wizard().onLaunched(rows[1]));await ui.do(()=>wizard().onClose());
 assert.equal(reads.length,2);assert.equal(get(ps(11))["aria-pressed"],true);
 await click(ps(10));assert.equal(window.location.searchParams.get("ps"),marker(10));
 await click("ps-inspect-btn");assert.equal(get(drawer).rawJson.session_id,marker(10));
 await ui.do(()=>get(drawer).onClose());assert.equal(get(drawer).open,false);assert.equal(window.location.searchParams.get("ps_inspect"),null);
});
test("D • assistant sur une organisation disposant déjà d’un atelier et reprise après indisponibilité des sessions",async t=>{
 let n=0;
 const {ui,get,click}=await sessions(t,{mode:"administration",path:"/sessions?subtab=isolated",stubs:{
  listPersistentWorkspaces:async()=>[ws(10,"projets")],
  persistentSessions:async()=>{if(++n===1)throw new HumanApiError(503,"service_unavailable","indisponible");return [];}
 }});
 await click("sessions-btn-retry-3");assert.equal(n,2);
 await click("sessions-btn-new-persistent-session");assert.equal(ui.nodes.find(x=>x.onLaunched).open,true);
 await ui.do(()=>ui.nodes.find(x=>x.onLaunched).onClose());await click("sessions-btn-refresh-3");assert.equal(n,3);
 assert.equal(get(family("isolated"))["aria-pressed"],true);
});
test("D • reprendre un lien sur la session isolée exacte puis filtrer, effacer le filtre et traiter le retour de l’historique",async t=>{
 const visit=browser(t);
 const {ui,get,click,change}=await sessions(t,{path:"/sessions?ps="+marker(11)+"&ps_inspect="+marker(11)+"&session="+secondUuid,
  stubs:{persistentSessions:async()=>[persistent(10),persistent(11)],resources:async()=>({items:[resource(uuid),resource(secondUuid)]})}});
 assert.equal(get(ps(11))["aria-pressed"],true);assert.equal(get(drawer).rawJson.session_id,marker(11));
 assert.equal(get("sessions-btn-button-item-2-1")["aria-pressed"],true);
 await ui.do(()=>get(drawer).onClose());await change("ps-search-input","work:10");
 get(ps(10));assert.ok(!ui.get(ps(11)));assert.equal(window.location.searchParams.get("ps_q"),"work:10");
 await click("ps-search-clear-btn");get(ps(11));await change("ps-search-input","absent");assert.ok(!ui.get(ps(10)));
 await click("ps-search-empty-clear-btn");assert.equal(get("ps-search-input").value,"");
 await visit(ui,"/sessions?ps="+marker(10)+"&ps_inspect="+marker(10)+"&session="+uuid);
 assert.equal(get(drawer).rawJson.session_id,marker(10));assert.equal(get(ps(10))["aria-pressed"],true);
 await visit(ui,"/sessions");assert.equal(get(drawer).open,false);
});
test("D • historique paginé, reprise des curseurs après interruption et disparition d’une session devenue terminale",async t=>{
 const calls=[];let failures=2;
 const slot=(items,next_cursor=null)=>({items,next_cursor,has_more:!!next_cursor});
 const {ui,get,click}=await sessions(t,{stubs:{persistentSessionPages:async o=>{
  const cursor=o.activeCursor??o.historyCursor??"start";calls.push(cursor);
  if(cursor==="more")return {active:slot([persistent(11)]),history:slot([])};
  if(cursor==="next" && failures-->0)throw new Error("lecture interrompue");
  return {active:slot([persistent(10)],"more"),history:cursor==="next"?slot([persistent(11,"stopped")]):slot([persistent(12,"stopped")],"next")};
 }}});
 await click("ps-active-more-btn");get(ps(11));
 await click("ps-history-next-btn");get("ps-page-error");get(ps(12));
 await click("ps-page-retry-btn");get("ps-page-error");
 await click("ps-page-retry-btn");assert.ok(!ui.get("ps-page-error"));assert.ok(!ui.get(ps(12)));
 assert.equal(ui.nodes.filter(x=>x["data-testid"]===ps(11)).length,1);
 assert.match(textOf(get("ps-page-scope")),/1 active/);
 await click("ps-history-prev-btn");get(ps(12));
 assert.deepEqual(calls,["start","more","next","next","next","start"]);
});
test("D • une liste Unleash vide puis interrompue retrouve les ateliers, filtres, sélections et volet de détail",async t=>{
 let n=0;const visit=browser(t);
 const {ui,get,click}=await sessions(t,{mode:"administration",ops:role,path:"/sessions?subtab=workspaces",stubs:{listPersistentWorkspaces:async()=>{
  if(++n===3)throw new Error("lecture interrompue");return n<3?[]:[ws(10,"projets"),ws(11,"docs"),ws(12)];}}});
 await click("sessions-btn-refresh-2");await click("pw-empty-refresh-btn");await click("sessions-btn-retry-2");
 assert.equal(n,4);
 await click("pw-ws-filter-projets");get("pw-row-"+marker(10));assert.ok(!ui.get("pw-row-"+marker(11)));
 await click("pw-ws-filter-unassigned");get("pw-row-"+marker(12));assert.ok(!ui.get("pw-row-"+marker(10)));
 await click("pw-ws-filter-all");assert.equal(window.location.searchParams.get("ws"),null);
 await click("pw-inspect-"+marker(11));assert.equal(get(inspection).rawJson.workspace_id,marker(11));
 await ui.do(()=>get(inspection).onClose());assert.equal(get(inspection).open,false);
 await visit(ui,"/sessions?subtab=workspaces&ws_inspect="+marker(10));assert.equal(get(inspection).rawJson.workspace_id,marker(10));
 await visit(ui,"/sessions?subtab=workspaces");assert.equal(get(inspection).open,false);
});
test("M338-AIG-D013 • le sous-onglet du lien doit être appliqué lors du retour navigateur comme au premier rendu",async t=>{
 const visit=browser(t);
 const {ui,get,click}=await sessions(t,{mode:"administration",ops:role,path:"/sessions?subtab=isolated",stubs:{persistentSessions:async()=>[]}});
 assert.equal(get(family("isolated"))["aria-pressed"],true);await click(family("nominative"));
 assert.equal(get(family("nominative"))["aria-pressed"],true);
 await visit(ui,"/sessions?subtab=isolated");assert.equal(window.location.searchParams.get("subtab"),"isolated");
 assert.equal(get(family("isolated"))["aria-pressed"],true);
});
test("M338-AIG-D014 • deux espaces homonymes doivent fournir deux sélecteurs stables comme leurs libellés distincts",async t=>{
 const {ui,get}=await sessions(t,{mode:"administration",ops:role,path:"/sessions?subtab=workspaces",stubs:{
  listPersistentWorkspaces:async()=>[ws(10,"projets"),ws(11,"projets")] }});
 const filters=ui.nodes.filter(x=>x.tag==="button"&&[marker(410),marker(411)].includes(x.key));
 assert.equal(filters.length,2);assert.notEqual(textOf(filters[0]),textOf(filters[1]));
 for(let i=0;i<filters.length;i++){
  const n=filters[i];await ui.do(()=>n.onClick());get("pw-row-"+marker(i+10));
 }
 assert.equal(new Set(filters.map(x=>x["data-testid"])).size,2);
});
