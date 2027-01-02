import { test } from "node:test";
import assert from "node:assert/strict";
import { renderView } from "./r2-view-harness.mjs";
import { HumanApiClient, HumanSuperseded } from "../src/human-api.ts";
import { JournalStore } from "../src/journal-store.ts";
import { identity, event, page, errorResponse, uuid, secondUuid } from "./human-fixtures.mjs";

const noop=()=>{};
function client(t,read) {
  const api=new HumanApiClient("fixture",{onAuthentication:noop,onContextInvalidated:noop},read);
  t.after(()=>api.close());
  return api;
}

test("M338-AIG-B014 | client discards a late feed from a superseded context",async t=>{
  const first=Promise.withResolvers();
  let requests=0;
  const api=client(t,async path=>{
    if(path==="/api/v1/human/identity") return Response.json(identity());
    return ++requests===1?first.promise:Response.json({total_pending:2,items:[],sources:[]});
  });
  await api.identity();
  api.selectContext("context-a");
  const old=api.suiteApprovalsFeed();
  api.selectContext("context-admin");
  assert.equal((await api.suiteApprovalsFeed()).total_pending,2);
  first.resolve(Response.json({items:[],sources:[],total_pending:8}));
  await assert.rejects(old,HumanSuperseded);
  assert.equal(requests,2);
});

test("M338-AIG-B016 | an isolated 429 pauses reads until an explicit, successful identity refresh",async t=>{
  let reads=0;
  const api=client(t,async path=>{
    if(path==="/api/v1/human/identity") return Response.json(identity());
    if (++reads===1) return errorResponse(429,"audit_read_budget_exhausted","contact_operator");
    return Response.json({items:[],sources:[],total_pending:2});
  });
  await api.identity();
  api.selectContext("context-admin");
  await assert.rejects(api.suiteApprovalsFeed(),{status:429});
  await assert.rejects(api.suiteApprovalsFeed(),{status:429});
  assert.equal(reads,1);
  api.allowReadAfterOperatorAction();
  await api.identity();
  assert.equal(api.readBudgetStopped,false);
  assert.equal((await api.suiteApprovalsFeed()).total_pending,2);
  assert.equal(reads,2);
});

test("M338-AIG-B013 | switching launch target aborts the old effect and rejects a late readiness reply",async t=>{
  const late=Promise.withResolvers(), issued=[];
  let old;
  const api={
    persistentWorkspaceReadiness:async (id,signal)=>{
      if(id===uuid) {old=signal;return late.promise;}
      return {state:"KILLED",ready:false,stage:"pod_starting"};
    },
    issuePersistentWorkspaceUiTicket:async id=>{issued.push(id);throw new Error("unexpected");},
  };
  const ui=await renderView("WorkspaceLaunchView",{workspaceId:uuid,api,onBack:noop},"en");
  t.after(()=>ui.close());
  await ui.change({workspaceId:secondUuid});
  assert.equal(old.aborted,true);
  await ui.do(()=>late.resolve({state:"RUNNING",ready:true,stage:"ready"}));
  assert.deepEqual(issued,[]);
  assert.equal(ui.get("workspace-launch-view")["data-launch-outcome"],"killed");
});

test("M338-AIG-B012 | metadata stream preserves order through overlapping SSE and a late history page",async t=>{
  const make=n=>{
    const row=event("metadata","case-"+n);
    row.metadata.id="00000000-0000-4000-8000-"+String(n).padStart(12,"0");
    row.metadata.received_at=new Date(1800000000000+n*1000).toISOString();
    return row;
  };
  const history=Promise.withResolvers();
  let publish;
  const reads={
    recentEvents:async ({cursor})=>cursor?history.promise:page("context-a",[make(3),make(2)],{live_cursor:"p3",has_more:true,next_cursor:"prior"}),
    listen:async (selection,signal,onPage,status)=>{publish=onPage;status("live");},
  };
  const clock={now:Date.now,visible:()=>true,clearTimer:clearTimeout,setTimer:setTimeout};
  const store=new JournalStore(reads,clock,noop);
  t.after(()=>store.close());
  await store.open();
  const older=store.loadOlder();
  publish({items:[make(3),make(4),make(5)],has_more:false},"p5");
  history.resolve(page("context-a",[make(2),make(1)]));
  await older;
  assert.deepEqual(store.state.items.map(e=>e.metadata.resource.resource_id),[5,4,3,2,1].map(n=>"case-"+n));
  assert.equal(store.state.received,2);
});
