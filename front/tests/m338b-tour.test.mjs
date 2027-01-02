import { test } from "node:test";
import assert from "node:assert/strict";
import { renderComponent, renderView } from "./r2-view-harness.mjs";
import { buildAiGuardTourSteps } from "../src/components/tour/ai-guard-tour-steps.ts";
import { context, principal } from "./human-fixtures.mjs";

test("M338-AIG-024 | the actual Card section must carry the tour marker supplied by the first workspace view",async t=>{
  const step=buildAiGuardTourSteps().find(s=>s.id==="personal-unleash-atelier");
  const ui=await renderView("WorkspacesView",{
    api:{listPersistentWorkspaces:async()=>[]},context:context(),capabilities:null,principal,
    refreshSignal:0,routeQuery:{},onOpenWorkspaceLaunch(){},onOpenWorkspaceDetail(){},onBackToWorkspaces(){},
  },"fr");
  t.after(()=>ui.close());
  const props=ui.get("user-workspace-empty");
  const marker=props["data-tour"];
  assert.equal(step.target,'[data-tour="'+marker+'"]');
  const card=await renderComponent("ui","Card",{...props,children:"Atelier"},"fr");
  t.after(()=>card.close());
  const section=card.get("user-workspace-empty");
  assert.equal(section.tag,"section");
  assert.equal(section["data-tour"],marker);
});
