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
import {HumanApiError} from "../src/human-api.ts";
const stamp="2027-01-01T10:00:00Z";
const item=(i,extra={})=>({approval_id:marker(i),evaluation_id:marker(i+100),action_label:"Document "+i,
 action_summary:"Relecture "+i,requester_display_name:"Office",target_scope_label:"office",reason_code:"review",
 reason_message:"Relecture",policy_version:"1",status:"pending",requested_at:stamp,expires_at:null,can_decide:true,
 data_workspace_id:marker(i+500),data_workspace_slug:"office-"+i,...extra});
const page=(items,extra={})=>({items,malformed_count:0,...extra});
const entry=(i,patch={})=>({app:"ai-guard",kind:"approval",id:marker(i),title:"Rapport "+i,
 target_path:"/approvals",created_at:stamp,priority:"normal",workspace:"office",...patch});
const feed=items=>({items,sources:[{app:"ai-guard",status:"ok",total_pending:items.length}],total_pending:items.length});
const result=(request,ok=true)=>({version:1,batch_id:marker(95),decision:request.decision,decided_at:stamp,
 batch_audit_event_id:marker(96),batch_audit_hash:"b".repeat(64),
 succeeded:ok?request.ids.map(id=>({id,decision:request.decision,audit_event_id:marker(99),audit_hash:"a".repeat(64)})):[],
 failed:ok?[]:request.ids.map(id=>({id,error:"already_decided_or_expired"}))});
const drawer="approval-inspection-drawer",review="approval-confirm-dialog",search="m321-approvals-search",suite="m321-approvals-tab-suite";
const inbox=n=>"m321-suite-inbox-item-"+marker(n);
const decide=(n,decision="approve")=>"m321-suite-"+decision+"-next-"+marker(n);
async function approvals(t,{path="/approvals",stubs={},lang="fr"}={}){
 window.location=new URL(path,"https://ai-guard.cloud.demo.ovpt.ai");
 const nav=[],states=[],alerts=[],resolved=[];
 for(const category of ["success","info","error"])t.mock.method(noopToast,category,msg=>alerts.push([category,msg]));
 const api={pendingApprovals:async()=>page([item(1),item(2)]),...stubs};
 const ui=await renderView("ApprovalsView",{api,context:admin(),refreshSignal:0,onNavigate:x=>nav.push(x),
 onApprovalsStateChange:x=>states.push(x),onSuiteResolved:(...args)=>resolved.push(args)},lang);
 const a=actions(t,ui);const confirm=()=>ui.do(()=>a.get(review).onConfirm());
 return {...a,api,nav,states,alerts,resolved,confirm};
}
test("D • file indisponible, reprise après 404 et 503, résultat illisible puis retour à une file vide vérifiée",async t=>{
 let n=0;
 const {ui,get,click,states}=await approvals(t,{stubs:{pendingApprovals:async()=>{
  ++n;if(n===1)throw new HumanApiError(404,"not_found","absent");if(n===2)throw new Error("503");
  return page([],{malformed_count:n===3?2:0});
 }}});
 get("approvals-title-empty");await click("approvals-btn-retry");
 get("approvals-alert-retry");await click("approvals-btn-retry-2");
 get("approvals-unreadable-state");get("approvals-malformed-warning");await click("approvals-btn-retry-3");
 get("approvals-empty-no-approvals-title");assert.ok(!ui.get("approvals-malformed-warning"));
 assert.deepEqual(states.map(s=>[s.count,s.malformedCount]),[[null,0],[null,0],[0,2],[0,0]]);
});
test("D • filtrer par espace puis par terme, reprendre toutes les demandes et ouvrir le journal depuis le volet",async t=>{
 const {ui,get,click,change,nav}=await approvals(t);
 const num=()=>ui.nodes.filter(x=>x["data-testid"]==="approval-pending-card").length;
 await click("approvals-ws-filter-office-1");assert.equal(num(),1);assert.equal(window.location.searchParams.get("workspace"),marker(501));
 await change(search,"Relecture 2");get("approvals-filter-empty-state");
 await click("approvals-btn-show-all-workspaces");assert.equal(num(),1);assert.equal(window.location.searchParams.has("workspace"),false);
 await click("approval-inspect-btn");assert.equal(get(drawer).rawJson.approval_id,marker(2));
 await click("m321-approval-open-journal");assert.deepEqual(nav,["journal"]);assert.equal(get(drawer).open,false);
 await change(search,"");await click("approvals-ws-filter-office-1");await click("approvals-ws-filter-all");assert.equal(num(),2);
 await click("approval-inspect-btn");await ui.do(()=>get(drawer).onClose());assert.equal(window.location.searchParams.has("inspect"),false);
});
test("D • réponse de décision perdue, relecture en échec, demande encore en attente puis décision confirmée par le serveur",async t=>{
 let n=0;const writes=[];
 const {ui,get,click,change,states,confirm}=await approvals(t,{stubs:{
  pendingApprovals:async()=>{++n;if(n===2)throw new Error("lecture impossible");
   return page(n<4?[item(1)]:[item(1,{status:"approved",can_decide:false,action_summary:"Dossier ".repeat(70)})]);},
  decideApproval:async(id,r)=>{writes.push([id,r.reason]);throw new Error("réponse perdue");}
 }});
 await click("approval-approve-btn");await change("approval-reason-input","  Accord de relecture  ");await confirm();
 get("approval-uncertain-notice");assert.equal(n,2);get("approval-reconcile-status");
 await click("approval-reconcile-btn");assert.equal(get(review).open,true);assert.equal(get("approval-reason-input").value.trim(),"Accord de relecture");
 await click("approval-reconcile-btn");assert.equal(get(review).open,false);assert.equal(states.at(-1).count,0);
 assert.deepEqual(writes,[[marker(1),"Accord de relecture"]]);
 await click("approval-history-expand-summary");assert.equal(get("approval-history-expand-summary")["aria-expanded"],true);
 await click("approval-history-expand-summary");assert.equal(get("approval-history-expand-summary")["aria-expanded"],false);
});
test("D • un conflit 409 ferme la décision, relit la file et ne revendique aucune confirmation locale",async t=>{
 let reads=0;
 const {ui,get,click,confirm,states,resolved,alerts}=await approvals(t,{stubs:{
  pendingApprovals:async()=>page([++reads===1?item(1):item(1,{status:"denied",can_decide:false})]),
  decideApproval:async()=>{throw new HumanApiError(409,"conflict","décision déjà prise");}
 }});
 await click("approval-deny-btn");await confirm();assert.equal(reads,2);assert.equal(states.at(-1).count,0);
 assert.equal(get(review).open,false);get("approval-history-inspect-btn");
 assert.deepEqual(resolved,[]);assert.ok(alerts.some(([k])=>k==="error"));
});
test("D • contrat de vue paginée, recherche ciblée limitée à cinq pages puis ouverture manuelle du sixième résultat",async t=>{
 const cursors=[];
 const {ui,get,click,states}=await approvals(t,{path:"/approvals?inspect="+marker(6),stubs:{
  pendingApprovals:async(signal,opts)=>{const index=Number(opts?.cursor??1);cursors.push(index);
   return page(index===2?[item(1),item(2)]:[item(index)],{next_cursor:index===6?null:String(index+1)});}
 }});
 assert.deepEqual(cursors,[1,2,3,4,5]);assert.equal(states.at(-1).count,5);get("approval-inspect-lookup-notice");
 await click("approval-inspect-load-more");assert.equal(get(drawer).rawJson.approval_id,marker(6));assert.equal(states.at(-1).count,6);
 assert.ok(!ui.get("approval-inspect-lookup-notice"));assert.deepEqual(cursors,[1,2,3,4,5,6]);
});
test("D • relancer une inspection interrompue, ignorer une référence manquante puis recharger une sélection différente",async t=>{
 let n=0;
 const {ui,get,click}=await approvals(t,{path:"/approvals?inspect="+marker(5),stubs:{
  pendingApprovals:async()=>{if(++n===1)throw new Error("interrompu");return page([item(2)]);}
 }});
 assert.equal(get("approval-inspect-lookup-notice").role,"alert");
 await click("approval-inspect-retry");assert.equal(n,2);assert.equal(get("approval-inspect-lookup-notice").role,"status");
 await click("approval-inspect-dismiss");assert.ok(!ui.get("approval-inspect-lookup-notice"));
 assert.equal(window.location.searchParams.has("inspect"),false);await click("approval-inspect-btn");assert.equal(window.location.searchParams.get("inspect"),marker(2));
});
test("D • file Suite, destinataire de la demande externe et deux décisions successives sur les seules lignes locales",async t=>{
 let rows=[entry(1),entry(2,{priority:"high"}),entry(3,{app:"hector",priority:"low"})];const sends=[];
 const {ui,get,click,resolved}=await approvals(t,{stubs:{
  suiteApprovalsFeed:async()=>feed([...rows]),
  approvalsBatchDecide:async r=>{sends.push([r.ids[0],r.decision]);rows=rows.filter(x=>x.id!==r.ids[0]);return result(r);}
 }});
 await click(suite);assert.equal(window.location.searchParams.get("tab"),"suite");
 const link=new URL(get("approvals-link-suite-open-in-app-item-2").href);
 assert.match(link.hostname,/hector/);assert.equal(link.searchParams.get("inspect"),marker(3));
 await click(decide(1,"reject"));assert.ok(!ui.get(inbox(1)));get(inbox(2));
 await click(decide(2));assert.ok(!ui.get(inbox(2)));get(inbox(3));
 assert.deepEqual(sends,[[marker(1),"reject"],[marker(2),"approve"]]);
 assert.deepEqual(resolved,[["suite_approval_decided",marker(1)],["suite_approval_decided",marker(2)]]);
});
test("M338-AIG-D021 • un lot reçu avec zéro succès et une demande déjà traitée ne doit pas produire un succès Suite",async t=>{
 const received=[];
 const {ui,get,click,alerts,resolved}=await approvals(t,{path:"/approvals?tab=suite",stubs:{
  suiteApprovalsFeed:async()=>feed([entry(1)]),approvalsBatchDecide:async r=>{const reply=result(r,false);received.push(reply);return reply;}
 }});
 await click(decide(1));assert.deepEqual(received[0].succeeded,[]);
 assert.deepEqual(received[0].failed,[{id:marker(1),error:"already_decided_or_expired"}]);
 assert.deepEqual({banner:alerts.some(([k])=>k==="success"),resolved},{banner:false,resolved:[]});
});
test("M338-AIG-D022 • une ancienne lecture Suite ne doit pas restaurer une demande absente de la dernière actualisation",async t=>{
 let n=0;const pending=deferred();
 const {ui,get}=await approvals(t,{path:"/approvals?tab=suite",stubs:{
  suiteApprovalsFeed:async()=>++n===1?pending.promise:feed([entry(2)])
 }});
 await ui.change({refreshSignal:1});get(inbox(2));assert.ok(!ui.get(inbox(1)));
 await ui.do(()=>pending.resolve(feed([entry(1)])));assert.equal(n,2);assert.ok(ui.get(inbox(2)));
});
test("M338-AIG-D023 • un dossier désormais traité ne doit plus être compté dans le lot en préparation",async t=>{
 let done=false;
 const {ui,get,change,click}=await approvals(t,{stubs:{pendingApprovals:async()=>page([item(1,done?{status:"approved",can_decide:false}:{})])}});
 await change("m321-approval-select-checkbox",true);get("m321-approvals-batch-bar");await click("approvals-btn-clear-selection");assert.ok(!ui.get("m321-approvals-batch-bar"));
 await change("m321-approval-select-checkbox",true);done=true;await ui.change({refreshSignal:1});
 assert.ok(!ui.get("m321-approval-select-checkbox"));get("approval-history-inspect-btn");
 assert.ok(!ui.get("m321-approvals-batch-bar"));
});
test("M338-AIG-D024 • le détail d’une demande devenue historique doit abandonner son ancien état en attente",async t=>{
 let done=false;
 const {ui,get,click,states}=await approvals(t,{stubs:{pendingApprovals:async()=>page([item(1,done?{status:"approved",can_decide:false}:{})])}});
 await click("approval-inspect-btn");assert.equal(get(drawer).rawJson.status,"pending");
 done=true;await ui.change({refreshSignal:1});assert.equal(states.at(-1).count,0);get("approval-history-inspect-btn");
 assert.notEqual(get(drawer).rawJson?.status,"pending");
});
