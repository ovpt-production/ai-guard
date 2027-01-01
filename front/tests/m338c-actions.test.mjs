import {test} from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {workerIdentity,uuid,secondUuid,context} from "./human-fixtures.mjs";
import {usagePage,quotaBody} from "./admin-fixtures.mjs";
import {parseUsagePage,parseHumanQuota} from "../src/admin-model.ts";

const fixture=new URL("./r2-view-harness.mjs",import.meta.url).href;
const hook=registerHooks({load(url,c,next){
  const result=next(url,c);
  if(url!==fixture)return result;
  return {...result,source:Buffer.from(result.source).toString().replace("DropdownMenu: widget, Tabs: widget,",
    "RadixSelect: wrapped('RadixSelect'), DropdownMenu: widget, Tabs: widget,")};
}});
const {renderView,renderComponent}=await import(fixture);
hook.deregister();

async function usage(t){
  const ctx=workerIdentity().contexts[0];
  ctx.id="b".repeat(64);
  const anchors={contextId:ctx.id,authorizationVersion:ctx.authorization_version};
  const items=[uuid,secondUuid].map(id=>({
    attempt_id:id,worker_id:id,terminal_observation_id:"done",
    started_at:"2026-11-18T10:00:00.000000000Z",finished_at:"2026-11-18T10:00:01.000000000Z",
    duration_ns:"1000000000",cpu_millicore_nanoseconds:"1000000000000",memory_byte_nanoseconds:"1073741824000000000",
    method_version:1,billable:false,source:{authority_id:"local",runtime_kind:"docker",container_id:"one",spec_hash:"0".repeat(64),provenance:"observed"},
  }));
  const files=[],queries=[],destinations=[];
  const api={
    usage:async(cursor,signal,limit,filter)=>{queries.push(filter);return parseUsagePage(usagePage(ctx.id,{items}),anchors);},
    quota:async()=>parseHumanQuota(quotaBody(ctx.id),anchors),
    usageExport:async filter=>{files.push(filter);throw new Error("stop before download");},
  };
  const ui=await renderView("UsageView",{api,context:ctx,refreshSignal:0,onNavigate:(...args)=>destinations.push(args)},"fr");
  t.after(()=>ui.close());
  return {ui,files,queries,destinations,click:id=>ui.do(()=>ui.get(id).onClick())};
}
test("M338-AIG-C013 | opening a specific allocation should carry its identity to each destination",async t=>{
  const {destinations,click}=await usage(t);
  for(const id of [uuid,secondUuid]) {
    await click("m321-usage-open-journal-"+id);
    await click("m321-usage-open-supervision-"+id);
  }
  assert.equal(destinations.length,4);
  assert.notDeepEqual(destinations.slice(0,2),destinations.slice(2),"two different rows emit identical navigation requests");
});
test("trace, workspace, period and file format reach the request for the same selection",async t=>{
  const {ui,queries,files,click}=await usage(t);
  await ui.do(()=>ui.get("m321-usage-trace-filter").onChange({target:{value:"  ref-1 "}}));
  await ui.do(()=>ui.get("m321-usage-ws-filter").onChange({target:{value:"  Nord "}}));
  for (const period of ["7d","90d","30d"]){
    await click("m321-usage-period-"+period);
    assert.deepEqual(queries.at(-1),{period,trace:"ref-1",ws:"Nord"});
  }
  await click("m321-usage-apply-filters");
  await click("m321-usage-export-json");
  assert.deepEqual(files.at(-1),{...queries.at(-1),format:"json"});
  await click("m321-usage-export-csv");
  assert.deepEqual(files.at(-1),{...queries.at(-1),format:"csv"});
});
test("critical queue filters urgent items and the selected batch is recoverable after a failed request",async t=>{
  const seen=[];
  const items=[10,70].map((n,i)=>({
    approval_id:"item-"+i,evaluation_id:"eval-"+i,action_label:"Document",action_summary:"Dossier "+i,
    requester_display_name:"Office",target_scope_label:"office",reason_code:"review",reason_message:"Review",
    policy_version:"1",status:"pending",requested_at:new Date().toISOString(),
    expires_at:new Date(Date.now()+n*60000).toISOString(),can_decide:true,
  }));
  const api={
    pendingApprovals:async()=>({items,malformed_count:0}),
    suiteApprovalsFeed:async()=>({items:[],total_pending:0,sources:[]}),
    approvalsBatchDecide:async input=>{seen.push(input);throw new TypeError("disconnected");},
  };
  const ui=await renderView("ApprovalsView",{api,context:context("admin","administration"),refreshSignal:0},"fr");
  t.after(()=>ui.close());
  const click=id=>ui.do(()=>ui.get(id).onClick());
  const cards=()=>ui.nodes.filter(n=>n["data-testid"]==="approval-pending-card");
  assert.equal(cards().length,2);
  await click("m321-approvals-tab-suite");
  await click("m321-approvals-tab-critical");
  await click("m321-approvals-urgent-filter");
  assert.equal(cards().length,1);
  await ui.do(()=>ui.get("m321-approval-select-checkbox").onChange());
  await ui.do(()=>ui.get("m321-approvals-batch-ttl").onChange({target:{value:"15"}}));
  assert.equal(ui.get("m321-approvals-batch-ttl").value,15);
  await ui.do(()=>ui.get("m321-approvals-batch-reason").onChange({target:{value:"Recherche"}}));
  await click("m321-approvals-batch-reject");
  assert.deepEqual(seen[0].ids,["item-0"]);
  assert.equal(seen[0].decision,"reject");
  assert.equal(ui.get("m321-approvals-batch-reason").value,"Recherche");
  await click("approvals-btn-clear-selection");
  assert.equal(ui.get("m321-approvals-batch-bar"),undefined);
  await click("approval-inspect-btn");
  assert.ok(ui.get("approval-inspection-drawer")?.open);
});
test("personal requests: edit the draft, retry after interruption and display the confirmed status",async t=>{
  const actions=[];
  let offline=true;
  const api={
    meRequestsAndBlocks:async()=>({summary:{blocked_count:0,pending_requests_count:0,resolved_count:0},blocks:[],requests:[]}),
    createPersonalEgressRequest:async input=>{
      actions.push(input);
      if(offline)throw new TypeError("offline");
      return {host:input.host,request_id:"local-1"};
    },
  };
  const notices=[];
  const ui=await renderComponent("components","PersonalBlocksPanel",{api,onNotify:v=>notices.push(v)},"fr");
  t.after(()=>ui.close());
  const change=(id,value)=>ui.do(()=>ui.get(id).onChange({target:{value}}));
  const click=id=>ui.do(()=>ui.get(id).onClick());
  await click("personal-blocks-btn-refresh");
  await change("m321-personal-request-host","exemple.invalid");
  assert.equal(ui.get("m321-personal-request-submit").disabled,true);
  await change("m321-personal-request-reason","Dossier documentation");
  await click("m321-personal-request-submit");
  assert.equal(ui.get("personal-blocks-alert").role,"alert");
  assert.equal(ui.get("m321-personal-request-host").value,"exemple.invalid");
  offline=false;
  await click("m321-personal-request-submit");
  assert.deepEqual(actions[0],actions[1]);
  assert.equal(notices.length,1);
  assert.equal(ui.get("m321-personal-request-host").value,"");
});
