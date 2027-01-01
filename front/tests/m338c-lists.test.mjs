import {format} from "node:util";
import {test} from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {context,catalogue,organization,principal,event,page,uuid,secondUuid} from "./human-fixtures.mjs";
import {membership,membershipPage} from "./admin-fixtures.mjs";

const fixture=new URL("./r2-view-harness.mjs",import.meta.url).href;
const hook=registerHooks({load(url,c,next){
  const r=next(url,c);
  if(url!==fixture)return r;
  const source=Buffer.from(r.source).toString().replace("function ensureDomHost()","export function ensureDomHost()")
    .replace("DropdownMenu: widget, Tabs: widget,","RadixSelect: wrapped('RadixSelect'), DropdownMenu: widget, Tabs: widget,")
    .replace('if (spec.endsWith("/Toast.tsx")) return { useToast: () => noopToast };',
      'if (spec === "@radix-ui/react-dropdown-menu") return widget; if (spec.endsWith("/Toast.tsx")) return { useToast: () => noopToast };');
  return {...r,source};
}});
const {ensureDomHost,renderView,renderComponent,makeTrends,textOf}=await import(fixture);
hook.deregister();
ensureDomHost();
window.location=new URL("https://example.invalid/");
const admin=()=>({...context("admin","administration"),operations:catalogue({
  memberships_read:organization,events_read_metadata:organization,journal_trends_read:organization,
  egress_policies_read:organization,egress_coverage_read:organization,egress_attempts_read:organization,egress_grants_read:organization,
})});
async function mount(t,name,api,props={}){
  const ui=await renderView(name,{api,context:admin(),principal,refreshSignal:0,capabilities:null,...props},"fr");
  t.after(()=>ui.close());
  await ui.do();
  return {ui,click:id=>ui.do(()=>ui.get(id).onClick())};
}

test("empty approvals route to the simulator, then a completed item retains its workspace in inspection",async t=>{
  const rows=[],destinations=[];
  const api={pendingApprovals:async()=>({items:[...rows],malformed_count:0})};
  const {ui,click}=await mount(t,"ApprovalsView",api,{onOpenSimulator:()=>destinations.push("simulator")});
  await click("approvals-empty-sim-btn");
  assert.deepEqual(destinations,["simulator"]);
  rows.push({approval_id:"item-1",evaluation_id:"eval-1",action_label:"Document",action_summary:"Dossier",
    requester_display_name:"Office",target_scope_label:"office",reason_code:"review",reason_message:"Review",
    policy_version:"1",status:"approved",requested_at:new Date().toISOString(),expires_at:null,can_decide:false,
    data_workspace_id:uuid,data_workspace_slug:"office-nord"});
  await ui.change({refreshSignal:1});
  assert.ok(textOf(ui.get("approval-history-workspace-badge")).length>0);
  await click("approval-history-inspect-btn");
  assert.equal(ui.get("approval-inspection-drawer").open,true);
  await ui.do(()=>ui.get("approval-inspection-drawer").onClose());
  rows.push({...rows[0],approval_id:"item-2",evaluation_id:"eval-2",status:"pending",can_decide:true});
  await ui.change({refreshSignal:2});
  await click("approval-deny-btn");
  assert.equal(ui.get("approval-confirm-dialog").open,true);
  await ui.do(()=>ui.get("approval-confirm-dialog").onClose());
  assert.equal(ui.get("approval-confirm-dialog").open,false);
});

test("members filter distinguishes active, inactive and all, preserving the search",async t=>{
  const members=[membership({display_name:"Bureau Nord"}),membership({membership_id:secondUuid,display_name:"Bureau Sud",active:false})];
  const {ui,click}=await mount(t,"UsersView",{memberships:async()=>membershipPage("admin",{items:members})},{onContextChanged(){}});
  assert.ok(ui.text.includes("Bureau Nord")&&ui.text.includes("Bureau Sud"));
  await click("users-filter-active");
  assert.ok(ui.text.includes("Bureau Nord")&&!ui.text.includes("Bureau Sud"));
  await click("users-filter-inactive");
  assert.ok(!ui.text.includes("Bureau Nord")&&ui.text.includes("Bureau Sud"));
  await click("users-filter-all");
  assert.ok(ui.text.includes("Bureau Nord")&&ui.text.includes("Bureau Sud"));
});

test("journal workspace filtering, reset and trend windows send the selected horizon",async t=>{
  const periods=[];
  const rows=[uuid,secondUuid].map((id,i)=>{
    const row=event("metadata","dossier-"+i);
    Object.assign(row.metadata,{id,data_workspace_id:id,data_workspace_slug:"office-"+i});
    return row;
  });
  const api={recentEvents:async()=>page("admin",rows,{live_cursor:null}),journalTrends:async win=>{
    periods.push(win);return makeTrends(win,"2026-12-30T00:00:00Z");
  }};
  const {ui,click}=await mount(t,"JournalView",api);
  await click("journal-ws-filter-office-1");
  assert.match(textOf(ui.get("journal-shown-count")),/1\s*\/\s*2/);
  await click("journal-ws-filter-all");
  assert.match(textOf(ui.get("journal-shown-count")),/2\s*\/\s*2/);
  for(const window of ["24h","7d","1h"]){
    await click("journal-trend-"+window);
    assert.equal(periods.at(-1),window);
  }
});

test("read-only view selection loads the selected list for every visible section",async t=>{
  const reads=[];
  const list=k=>async q=>{reads.push([k,q]);return {items:[],has_more:false,evaluated_at:new Date().toISOString()};};
  const api={egressPolicies:list("policies"),egressAttempts:list("attempts"),egressCoverage:list("coverage"),egressGrants:list("grants")};
  const {ui}=await mount(t,"EgressView",api);
  for(const id of ["coverage","pending","attempts","denied","grants","revocations"]){
    const select=ui.nodes.find(n=>n.value&&n.onValueChange&&Array.isArray(n.children));
    assert.ok(select);
    await ui.do(()=>select.onValueChange(id));
    await ui.do();
    assert.ok(ui.nodes.some(n=>n.onValueChange&&n.value===id),id);
    assert.ok(ui.get("egress-tabpanel-"+id));
    const expected=id==="pending"||id==="denied"?"attempts":id==="revocations"?"grants":id;
    assert.equal(reads.at(-1)[0],expected);
  }
});

test("empty temporary session list: refresh, lifecycle filters, failed read and retry",async t=>{
  let refresh=0;
  const ui=await renderComponent("components","EphemeralSandboxesPanel",{data:{enabled:true,items:[]},
    loading:false,readFailed:false,busyIds:new Set(),canStop:false,locale:"fr",onRefresh:()=>refresh++},"fr");
  t.after(()=>ui.close());
  await ui.do(()=>ui.get("ephemeral-sandboxes-refresh-btn").onClick());
  for(const name of ["destroyed","awaiting","active","all"]){
    const id="ephemeral-filter-"+name;
    await ui.do(()=>ui.get(id).onClick());
    assert.equal(ui.get(id)["aria-pressed"],true);
  }
  await ui.change({readFailed:true});
  await ui.do(()=>ui.get("ephemeral-sandboxes-btn-on-refresh").onClick());
  assert.equal(refresh,2);
});
test("login and mobile locale selectors display the active language after selection",async t=>{
  for(const variant of ["login","mobile","header"]){
    const id=variant+"-lang-toggle";
    const choices=[];
    const ui=await renderComponent("components","LanguageSelector",{variant,"data-testid":id,onLocaleSelect:v=>choices.push(v)},"fr");
    assert.equal(ui.get(id)["data-active-locale"],"fr");
    await ui.do(()=>ui.get(id+"-option-en").onSelect());
    assert.equal(ui.get(id)["data-active-locale"],"en");
    assert.deepEqual(choices,["en"]);
    await ui.close();
  }
});

test("M338-AIG-B006 | menu export and draft duplication must not emit invalid HTML for the revision date",async t=>{
  const nested=[];
  const log=console.error;
  t.mock.method(console,"error",(...args)=>{
    const text=format(...args);
    if(text.includes("cannot be a descendant"))nested.push(text.split("\n")[0]);
    else log(...args);
  });
  const ctx=admin();
  ctx.operations=catalogue({egress_policies_read:organization,egress_grant_approve:["granted","tenant","available"]});
  const destinations=[{host:"exemple.invalid",port:443,protocol:"https"}];
  const policy={policy_id:"item-1",session_id:"tenant",session_label:"Bureau Nord",owner_display_name:"Office",
    revision:"7",status:"active",default_action:"deny",destinations,updated_at:new Date().toISOString(),can_manage:true};
  const api={egressPolicies:async()=>({version:1,items:[policy],evaluated_at:new Date().toISOString()})};
  const {ui}=await mount(t,"EgressView",api,{context:ctx});
  const create=document.createElement.bind(document);
  let file=null,blob;
  t.mock.method(document,"createElement",tag=>tag==="a"?{click(){file=this.download;}}:create(tag));
  t.mock.method(URL,"createObjectURL",value=>{blob=value;return "blob:local";});
  t.mock.method(URL,"revokeObjectURL",()=>{});
  await ui.do(()=>ui.get("egress-export-btn").onSelect());
  assert.equal(file,"ai-guard-egress-rev-7.json");
  assert.deepEqual(JSON.parse(await blob.text()).destinations,destinations);
  await ui.do(()=>ui.get("egress-duplicate-btn").onSelect());
  const wizard=ui.nodes.find(n=>n.initialDraft?.destinations);
  assert.ok(wizard?.open);
  assert.deepEqual(wizard.initialDraft.destinations,destinations);
  assert.deepEqual(nested,[]);
});

async function sessions(t,mode="personal",initial=null) {
  const grant=["granted","own_and_shared","available"];
  const ctx={...context("ctx",mode),operations:catalogue({resources_read:grant,session_launch_prepare:grant,session_launch:grant,session_message_send:grant})};
  const acted=[];
  let state=initial;
  const api={
    resources:async()=>({items:[]}),listPersistentWorkspaces:async()=>[],workers:async()=>({items:[]}),
    sessionTargets:async()=>({items:[]}),
    persistentSessions:async()=>state?[{session_id:uuid,state,hardening:{cpus_millicores:250,memory_mb:512,pids_limit:128},
      image_ref:"example.invalid/work:1",container_name:"office",workspace_volume:"volume",created_at:1800000000,exec_count:0,checkpoint_count:0}]:[],
    detachPersistentSession:async id=>{acted.push(["detach",id]);state="detached";},
    attachPersistentSession:async id=>{acted.push(["attach",id]);state="running";},
  };
  const screen=await mount(t,"SessionsView",api,{context:ctx,capabilities:{features:{persistent_sessions_enabled:true}},
    onSwitchContexts:()=>acted.push(["chooser"]),onNavigate(){}});
  return {...screen,acted};
}
test("a persistent session detaches and reattaches to the same ID",async t=>{
  const {ui,click,acted}=await sessions(t,"personal","running");
  await click("ps-detach-btn");
  assert.equal(ui.get("ps-detach-btn"),undefined);
  await click("ps-attach-btn");
  assert.ok(ui.get("ps-detach-btn"));
  assert.deepEqual(acted,[["detach",uuid],["attach",uuid]]);
});
test("an empty personal list opens the persistent-session wizard",async t=>{
  const {ui,click}=await sessions(t);
  await click("sessions-empty-ps-wizard-btn");
  assert.ok(ui.nodes.some(n=>n.open&&n.onLaunched));
});
test("the administrative list links to the context chooser",async t=>{
  const {ui,click,acted}=await sessions(t,"administration");
  if(ui.get("sessions-family-tab-nominative"))await click("sessions-family-tab-nominative");
  await click("sessions-switch-personal-btn");
  assert.deepEqual(acted,[["chooser"]]);
});
