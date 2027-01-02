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
const iso="2027-01-01T10:00:00Z";
const row={attempt_id:uuid,kind:"decision",decision_id:secondUuid,grant_id:null,session_id:uuid,session_label:"Atelier",
 worker_id:secondUuid,destination:"atelier.invalid:443",host:"atelier.invalid",port:443,protocol:"https",outcome:"review",
 reason:"review",policy_source:"default",connection_status:"not_observed",connection_failure:null,bytes_up:null,
 bytes_down:null,duration_ms:null,observed_at:iso,audit_seq:"1",can_approve:false};
async function list(t,mode){
 const ui=await renderComponent("components/egress","EgressAttemptsPanel",{mode,attempts:[row],hasMore:false,loadingMore:false,
  canApprove:false,dismissedPendingIds:new Set()},"fr");
 t.after(()=>ui.close());return ui;
}
function validateDateMarkup(ui,expected){
 const nodes=root=>[root,...root.childNodes.flatMap(nodes)];
 const dates=nodes(ui.host).filter(n=>n.getAttribute("data-testid")==="relative-time-disclosure");
 assert.equal(dates.length,expected);
 const invalid=[];
 for(const node of dates){
  let element=node.parentNode;const path=[node.localName];
  while(element){
   path.unshift(element.localName);
   if(element.localName==="p"&&path.includes("details")){invalid.push(path.join(" > "));break;}
   element=element.parentNode;
  }
 }
 assert.deepEqual(invalid,[]);
}
test("D • la date dépliable reste valide dans le tableau du journal d’activité",async t=>{
 validateDateMarkup(await list(t,"journal"),1);
});
test("M338-AIG-D034 • le dernier signal de la carte d’environnement temporaire doit accepter la date dépliable",async t=>{
 const record={operation_id:uuid,mission_id:secondUuid,workflow:"aifm-ephemeral-unleash",profile:"example",
  display_status:"RUNNING",raw_state:"running",generation:1,policy_generation:1,
  isolation:{runtime_class:"example",namespace:"office",cluster_id:"fixture"},
  residual_pods:0,terminal:false,cleanup_confirmed:false,resources_absent:false,quota_held:true,
  created_at:1798800000,observed_at:1798800100,expires_at:1800000000,job_name:"office"};
 const ui=await renderComponent("components","EphemeralSandboxesPanel",{data:{enabled:true,items:[record],active_count:1,
  awaiting_approval_count:0,destroyed_count:0,residual_count:0},readFailed:false,busyIds:new Set(),loading:false,
  locale:"fr",canStop:false,canApprove:false},"fr");t.after(()=>ui.close());
 validateDateMarkup(ui,1);
});
test("M338-AIG-D035 • la carte d’activité en attente doit proposer le même balisage valide que sa ligne dans le journal",async t=>{
 validateDateMarkup(await list(t,"pending"),1);
});
test("M338-AIG-D036 • les dates d’émission et d’échéance doivent pouvoir se déplier dans une carte de suivi",async t=>{
 const grant={grant_id:uuid,source_kind:"policy_scope",selector_kind:"tenant",session_id:null,session_label:"Dossier",
  revision:"3",epoch:"2",status:"active",destinations:[{host:"atelier.invalid",port:443,protocol:"https"}],
  approver_display_name:"Office",reason:"Exemple",issued_at:iso,expires_at:"2027-02-01T10:00:00Z",revoked_at:null,can_revoke:false};
 const ui=await renderComponent("components/egress","EgressGrantsPanel",{mode:"grants",grants:[grant],
  canApprove:false,canRevoke:false},"fr");t.after(()=>ui.close());
 validateDateMarkup(ui,2);
});
