import { test } from "node:test";
import assert from "node:assert/strict";
import { renderView } from "./r2-view-harness.mjs";
import { uuid } from "./human-fixtures.mjs";

test("M338-AIG-B013 | respect the deadline even when readiness finishes after maxWaitMs",async t=>{
  let time=Date.now(), elapsed=1001;
  t.mock.method(Date,"now",()=>time);
  const polls=[], opens=[];
  const api={
    async persistentWorkspaceReadiness(){
      time+=elapsed;
      polls.push(elapsed);
      return {state:"RUNNING",ready:true,stage:"ready",expired:false,transition_active:false};
    },
    async issuePersistentWorkspaceUiTicket(){ opens.push(elapsed); throw new Error("end of unit test"); },
  };
  const ui=await renderView("WorkspaceLaunchView",{api,workspaceId:uuid,maxWaitMs:1000,onBack(){}},"fr");
  t.after(()=>ui.close());
  await ui.do();
  const outcome=ui.get("workspace-launch-view")["data-launch-outcome"];
  elapsed=999;
  await ui.do(()=>ui.get("workspace-launch-retry-btn").onClick());
  await ui.do();
  assert.deepEqual(polls,[1001,999]);
  assert.deepEqual({outcome,opens},{outcome:"timeout",opens:[999]});
});
