import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { renderView,renderComponent,textOf } from "./r2-view-harness.mjs";
import { HumanApiClient } from "../src/human-api.ts";
import { identity,principal,uuid,secondUuid } from "./human-fixtures.mjs";

const now=Math.floor(Date.now()/1000);
const workspace=(state,generation=1)=>({
  schema_version:"aifm.persistent-workspace.v1",workspace_id:uuid, installation_id:uuid,tenant_id:secondUuid,
  owner_principal_id:"fixture", owner_display_name:"Office",label:"Nord",state,generation,
  runtime_kind:"kubernetes",image_digest:"fixture",image_ref:"fixture",volume_name:"fixture",workload_name:"fixture",
  ui_base_path:"/ui-proxy/workspaces/"+uuid,resources:{cpu_millicores:1000,memory_mib:1024,storage_gib:1,pids_limit:16},
  idle_sleep_secs:1800,ttl_secs:86400,storage_bytes_used:0,created_at:now-7200,updated_at:now-500+generation,last_active_at:now-400,expires_at:now+3600,
});
const list=(...items)=>Response.json({schema_version:"aifm.persistent-workspace.v1",items});
async function mount(t,fetcher,personal=false) {
  const api=new HumanApiClient("fixture",{onAuthentication(){},onContextInvalidated(){}},async(path,options)=>{
    if(path==="/api/v1/human/identity") return Response.json(identity());
    return fetcher(path,options);
  });
  t.after(()=>api.close());
  await api.identity();
  const context=api.selectContext(personal?"context-a":"context-admin");
  context.capabilities.push("stop_session");
  const navigations=[];
  const ui=await renderView("WorkspacesView",{api,context,principal,capabilities:null,refreshSignal:0,routeQuery:{},
    onOpenWorkspaceLaunch:id=>navigations.push(id),onOpenWorkspaceDetail(){},onBackToWorkspaces(){}},"fr");
  await ui.do();
  return {ui,navigations};
}
test("M338-AIG-B022 | leaving the first-use screen cancels delayed automatic navigation",async t=>{
  const create=Promise.withResolvers();
  let posts=0;
  const {ui,navigations}=await mount(t,async(path,options)=>{
    if(options.method==="GET")return list();
    assert.equal(options.method,"POST");
    posts++;
    return create.promise;
  },true);
  const submit=ui.get("workspace-create-open-unleash-btn");
  await ui.do(()=>{submit.onClick();submit.onClick();});
  assert.equal(posts,1,"same-tick guard prevents duplicate creation");
  assert.equal(navigations.length,0);
  await ui.close();
  create.resolve(Response.json(workspace("PROVISIONING"),{status:201}));
  await setImmediate();
  assert.equal(navigations.length,0,"old screen invoked the parent navigation callback after unmount");
});

test("M338-AIG-B023 | a delayed list must not reverse a successful workspace pause",async t=>{
  const stale=Promise.withResolvers();
  let reads=0,posts=0;
  const {ui}=await mount(t,async(path,options)=>{
    if(options.method==="GET") return ++reads===2?stale.promise:list(workspace("RUNNING"));
    assert.equal(options.method,"POST");
    assert.ok(path.endsWith("/"+uuid+"/pause"));
    posts++;
    return Response.json(workspace("PAUSED",2));
  });
  t.after(()=>ui.close());
  const pause=()=>ui.get("workspace-row-pause-"+uuid);
  const label=()=>textOf(ui.get("workspaces-badge-item-2-"+uuid));
  const before=label();
  await ui.change({refreshSignal:1});
  assert.equal(reads,2);
  assert.equal(pause().disabled,false);
  await ui.do(()=>pause().onClick());
  await ui.do(()=>ui.get("ws-pause-dialog").onConfirm());
  await ui.do();
  assert.equal(posts,1);
  assert.equal(pause(),undefined);
  const fresh=label();
  assert.notEqual(fresh,before);
  await ui.do(()=>stale.resolve(list(workspace("RUNNING",1))));
  await ui.do();
  assert.deepEqual({label:label(),pauseAgain:!!pause()},{label:fresh,pauseAgain:false});
});

test("M338-AIG-B024 | editing a successful wizard request must produce a distinct operation",async t=>{
  const sent=[];
  const api=new HumanApiClient("fixture",{onAuthentication(){},onContextInvalidated(){}},async(path,options)=>{
    if(path==="/api/v1/human/identity")return Response.json(identity());
    assert.equal(path,"/api/v1/human/suite/provision-workspace");
    const payload=JSON.parse(options.body);
    sent.push(payload);
    return Response.json({...payload,version:1,receipt_id:"receipt",replayed:false,
      results:payload.apps.map(app=>({app,status:"created"}))});
  });
  t.after(()=>api.close());
  await api.identity();
  api.selectContext("context-admin");
  const ui=await renderComponent("components","SuiteProvisionWizardModal",{api,open:true,onClose(){}},"fr");
  t.after(()=>ui.close());
  async function submit(name){
    await ui.do(()=>ui.get("m321-provision-name").onChange({target:{value:name}}));
    const button=ui.get("m321-suite-provision-submit");
    assert.equal(button.disabled,false);
    await ui.do(()=>button.onClick());
    await ui.do();
    assert.ok(ui.get("m321-suite-provision-receipt"));
  }
  await submit("Bureau Nord");
  await submit("Bureau Sud");
  assert.deepEqual(sent.map(r=>r.slug),["bureau-nord","bureau-sud"]);
  assert.equal(new Set(sent.map(r=>r.idempotency_key)).size,2,"two different requests carried only one identity");
});
