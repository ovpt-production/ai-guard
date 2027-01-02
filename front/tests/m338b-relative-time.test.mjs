import { format } from "node:util";
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderView } from "./r2-view-harness.mjs";
import { context } from "./human-fixtures.mjs";

test("M338-AIG-B006 | a Suite inbox card with a real timestamp must not trigger HTML nesting errors", async t=>{
  const warnings=[];
  const original=console.error;
  t.mock.method(console,"error",(...args)=>{
    const line=format(...args);
    if (line.includes("cannot be a descendant") || line.includes("cannot contain a nested")) warnings.push(line.split("\n")[0]);
    else original(...args);
  });
  const api={
    pendingApprovals:async()=>({items:[],malformed_count:0}),
    suiteApprovalsFeed:async()=>({sources:[],total_pending:1,items:[{
      id:"office",title:"Dossier",app:"ai-guard",kind:"approval",
      created_at:new Date().toISOString(),target_path:"/approvals",priority:"normal",
    }]}),
  };
  const ui=await renderView("ApprovalsView",{api,context:context("admin","administration"),refreshSignal:0},"fr");
  t.after(()=>ui.close());
  assert.equal(warnings.length,0);
  await ui.do(()=>ui.get("m321-approvals-tab-suite").onClick());
  assert.ok(ui.get("m321-suite-inbox-item-office"));
  assert.deepEqual(warnings,[]);
});
