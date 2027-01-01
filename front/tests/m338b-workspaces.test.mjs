import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { context, principal, uuid, secondUuid } from "./human-fixtures.mjs";
import { parsePersistentWorkspaceRecord } from "../src/persistent-workspaces-model.ts";

// Observe the existing harness's no-op toast sink. The TSX module and its
// callbacks, state, scheduler and message catalogues are loaded unchanged.
const harness = new URL("./r2-view-harness.mjs",import.meta.url).href;
const hook = registerHooks({load(url,ctx,next) {
  const result = next(url,ctx);
  if (url !== harness) return result;
  const source = Buffer.from(result.source).toString().replace("const noopToast =","export const noopToast =");
  return {...result,source};
}});
const {renderView, textOf, noopToast} = await import(harness);
hook.deregister();

const now = Math.floor(Date.now()/1000);
function workspace(id,state,expires=now+3600,bytes=0) {
  return parsePersistentWorkspaceRecord({
    schema_version:"aifm.persistent-workspace.v1",workspace_id:id, installation_id:uuid,tenant_id:secondUuid,
    owner_principal_id:"fixture", owner_display_name:"Office",label:id===uuid?"Nord":"Sud", state, generation:1,
    runtime_kind:"kubernetes",image_digest:"fixture",image_ref:"fixture",volume_name:"fixture",workload_name:"fixture",
    ui_base_path:"/ui-proxy/workspaces/"+id,resources:{cpu_millicores:1000,memory_mib:1024,storage_gib:1,pids_limit:16},
    idle_sleep_secs:1800,ttl_secs:86400,storage_bytes_used:bytes,created_at:now-7200,updated_at:now-500,last_active_at:now-400,expires_at:expires,
  });
}
async function mount(t,rows,role="administration",routeQuery={}) {
  const paused=[], synced=[], notices=[];
  const old=noopToast.success;
  noopToast.success=value=>notices.push(value);
  const api={
    listPersistentWorkspaces:async()=>Object.assign([...rows],{can_sync_skills:true}),
    async pausePersistentWorkspace(id){paused.push(id);return workspace(id,"PAUSED");},
    async syncPersistentWorkspaceSkills(id){synced.push(id);return {workspace_id:id,status:"queued_for_next_start"};},
  };
  const ctx={...context("ctx",role),capabilities:["read_metadata","stop_session"]};
  const ui=await renderView("WorkspacesView",{api,context:ctx,capabilities:null,principal,refreshSignal:0,routeQuery,
    onOpenWorkspaceLaunch(){},onOpenWorkspaceDetail(){},onBackToWorkspaces(){}},"fr");
  t.after(async()=>{await ui.close();noopToast.success=old;});
  await ui.do();
  return {ui,paused,synced,notices,
    select:id=>ui.do(()=>ui.get("m321-ws-select-"+id).onChange()),
    click:id=>ui.do(()=>ui.get(id).onClick())};
}

test("M338-AIG-B007 | report only pauses actually performed in mixed-state selection", async t=>{
  const {ui,paused,notices,select,click}=await mount(t,[workspace(uuid,"RUNNING"),workspace(secondUuid,"ERROR")]);
  await select(uuid);
  await select(secondUuid);
  assert.ok(ui.get("m321-ws-bulk-pause"));
  await click("m321-ws-bulk-pause");
  assert.deepEqual(paused,[uuid]);
  assert.equal(notices.length,1);
  assert.match(notices[0],/1 réussi/);
});

test("M338-AIG-B008 | expired running row must not appear as active or receive bulk sync",async t=>{
  const {ui,synced,select,click}=await mount(t,[workspace(uuid,"RUNNING"),workspace(secondUuid,"RUNNING",now-60)]);
  assert.equal(ui.get("workspace-launch-"+secondUuid).disabled,true);
  assert.equal(ui.get("workspace-row-sync-"+secondUuid),undefined);
  assert.ok(ui.get("workspace-row-sync-"+uuid));
  await select(uuid);
  if(ui.get("m321-ws-select-"+secondUuid) && !ui.get("m321-ws-select-"+secondUuid).disabled) await select(secondUuid);
  await click("m321-ws-bulk-sync");
  await click("m321-ws-filter-active");
  const count=textOf(ui.get("m321-ws-filter-active"));
  assert.deepEqual({count,expiredVisible:!!ui.get("workspace-launch-"+secondUuid),synced},
    {count:"Actifs (1)",expiredVisible:false,synced:[uuid]});
});

test("M338-AIG-B009 | the personal requests tab must survive history restoration as it does first render",async t=>{
  const requests={tab:"blocks"};
  const {ui}=await mount(t,[],"personal",requests);
  const selected=()=>ui.get("m321-personal-tab-blocks")["aria-pressed"];
  assert.equal(selected(),true);
  await ui.change({routeQuery:{}});
  assert.equal(selected(),false);
  await ui.change({routeQuery:requests});
  assert.equal(selected(),true,"returning to ?tab=blocks selects the primary tab");
});

test("M338-AIG-B010 | expired-only history must not remove the ability to initialize a replacement workspace",async t=>{
  const {ui}=await mount(t,[],"personal");
  const create=()=>ui.get("workspace-create-open-unleash-btn");
  assert.ok(create());
  const expired=workspace(uuid,"RUNNING",now-60);
  await ui.change({refreshSignal:1,api:{listPersistentWorkspaces:async()=>[expired]}});
  await ui.do();
  assert.ok(ui.get("workspace-expired-notice"));
  assert.equal(ui.get("workspace-open-unleash-btn").disabled,true);
  assert.ok(create() && !create().disabled,"the only remaining launcher is disabled when personal history is expired");
});
