import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { uuid, catalogue } from "./human-fixtures.mjs";
import { usagePage, quotaBody } from "./admin-fixtures.mjs";
import { parseUsagePage,parseHumanQuota } from "../src/admin-model.ts";
import { parseHumanSummary } from "../src/summary-model.ts";

// The test harness provides generic wrappers for child controls. Include
// the RadixSelect control used by Overview, not yet in its wrapper list.
const harness=new URL("./r2-view-harness.mjs", import.meta.url).href;
const hook=registerHooks({load(url,c,next) {
  const r=next(url,c);
  if(url!==harness) return r;
  return {...r,source:Buffer.from(r.source).toString().replace("DropdownMenu: widget, Tabs: widget,",
    "RadixSelect: wrapped('RadixSelect'), DropdownMenu: widget, Tabs: widget,")};
}});
const {renderView,makeSummary,trendsCtx,textOf}=await import(harness);
hook.deregister();

const context={...trendsCtx,mode:"administration",operations:catalogue({
  summary_read:["granted","tenant","available"],usage_read:["granted","tenant","available"],
  quota_read:["granted","tenant","available"],
})};
const anchors={contextId:context.id,authorizationVersion:context.authorization_version};
function readings(duration) {
  const metrics={duration_ns:String(duration),cpu_millicore_nanoseconds:String(1000n*duration),
    memory_byte_nanoseconds:String(1073741824n*duration),method_version:1,billable:false};
  const item={...metrics,attempt_id:uuid,worker_id:uuid,terminal_observation_id:"done",
    started_at:"2026-11-18T10:00:00.000000000Z",
    finished_at:"2026-11-18T10:00:00."+String(duration).padStart(9,"0")+"Z",
    source:{authority_id:"local",runtime_kind:"docker",container_id:"one",spec_hash:"0".repeat(64),provenance:"observed"}};
  const summary=makeSummary("24h","2026-11-18T12:00:00Z");
  summary.mode="administration";
  summary.sections.usage={status:"ready",coverage:"complete_registry",data:{...metrics,allocations:"1"}};
  return {summary:async()=>parseHumanSummary(summary,anchors),guardTelemetry:async()=>null,
    quota:async()=>parseHumanQuota(quotaBody(context.id),anchors),
    usage:async()=>parseUsagePage(usagePage(context.id,{items:[item]}),anchors)};
}

for (const locale of ["fr","en"]) test("M338-AIG-B017 | overview and detail report the same one-core allocation in "+locale,async t=>{
  const props={api:readings(1000000n),context,refreshSignal:0,onboardingDismissed:true,onNavigate(){},onAccessDoubt(){}};
  const overview=await renderView("OverviewView",{...props},locale);
  t.after(()=>overview.close());
  const usage=await renderView("UsageView",{...props},locale);
  t.after(()=>usage.close());
  const read=()=>({
    summary:textOf(overview.get("overview-usage")).match(/[\d.,]+ vCPU·s/)[0],
    detail:usage.nodes.filter(n=>n.tag==="td").map(n=>textOf(n)).find(v=>v.includes("vCPU·s")),
  });
  const control=read();
  assert.ok(control.detail);
  assert.equal(control.summary,control.detail);
  const updated={api:readings(1999000n),refreshSignal:1};
  await overview.change(updated);
  await usage.change(updated);
  const refreshed=read();
  assert.match(refreshed.detail,/0[.,]001999 vCPU·s/);
  assert.equal(refreshed.summary,refreshed.detail);
});

test("M338-AIG-B018 | file selection must match the applied workspace filter while a draft is being edited", async t=>{
  const api=readings(1000000n), applied=[], exports=[];
  const read=api.usage;
  api.usage=async (...args)=>{applied.push(args[3]?.ws);return read();};
  api.usageExport=async params=>{exports.push(params.ws);throw new Error("stop before download");};
  const ui=await renderView("UsageView",{api,context,refreshSignal:0,onNavigate(){}},"fr");
  t.after(()=>ui.close());
  const type=value=>ui.do(()=>ui.get("m321-usage-ws-filter").onChange({target:{value}}));
  const click=id=>ui.do(()=>ui.get(id).onClick());
  await type("Nord");
  await click("m321-usage-apply-filters");
  await click("m321-usage-export-csv");
  assert.equal(applied.at(-1),"Nord");
  assert.equal(exports.at(-1),"Nord");
  await type("Sud");
  if(!ui.get("m321-usage-export-csv").disabled) await click("m321-usage-export-csv");
  assert.equal(exports.at(-1),applied.at(-1),"changed draft should not silently change the exported selection");
});
