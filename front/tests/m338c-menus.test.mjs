import {test} from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {identity,context,catalogue,organization,tenantScope} from "./human-fixtures.mjs";
import {translateMessage} from "../src/i18n/locales/index.ts";

// The test host provides actual React DOM and an in-memory element tree. Use
// Radix Root + Trigger for opening and closing menus. Their floating content
// is represented by the ordinary fixture container, without layout or portals.
const fixture=new URL("./r2-view-harness.mjs",import.meta.url).href;
const hook=registerHooks({load(url,c,next) {
  const r=next(url,c);
  if(url!==fixture)return r;
  const source=Buffer.from(r.source).toString()
    .replace("function ensureDomHost()","export function ensureDomHost()")
    .replace("const noopToast = {", "const noopToast = { clear(){}, info(){},")
    .replace("fullCompiled.set(path, compileFunction(outputText,", 'fullCompiled.set(path, compileFunction(outputText+(path.endsWith("/App")?"\\nexports.App = WorkspaceApp;":""),')
    .replace('DropdownMenu: widget, Tabs: widget,','DropdownMenu: new Proxy({}, {get:(_,key)=>["Root","Trigger"].includes(key)?require("@radix-ui/react-dropdown-menu")[key]:widget[key]}), RadixSelect: wrapped("RadixSelect"), Tabs: widget,')
    .replace("get nodes() { return nodes; }","host, get nodes() { return nodes; }");
  return {...r,source};
}});
const {renderComponent,renderView,ensureDomHost,makeSummary}=await import(fixture);
hook.deregister();
ensureDomHost();
globalThis.HTMLElement=document.body.constructor;
HTMLElement.prototype.closest=()=>null;
HTMLElement.prototype.contains=function(node){return node===this || this.childNodes.some(child=>child.contains(node));};
HTMLElement.prototype.scrollIntoView=()=>{};
document.documentElement.dataset={};
document.getElementById=()=>null;
document.querySelector=()=>null;
document.querySelectorAll=()=>[];
window.location=new URL("https://ai-guard.cloud.demo.ovpt.ai/login");
const visit=(state,title,path)=>{window.location=new URL(path,window.location);};
window.history={pushState:visit,replaceState:visit};

function hostElement(root,id){
  if(root.getAttribute("data-testid")===id)return root;
  for(const node of root.childNodes){
    const found=hostElement(node,id);
    if(found)return found;
  }
}
function props(node){
  const key=Object.keys(node).find(k=>k.startsWith("__reactProps"));
  assert.ok(key,"missing React host properties");
  return node[key];
}
function admin() {
  const ctx=context("office-admin","administration");
  ctx.operations=catalogue({summary_read:tenantScope,resources_read:organization,events_read_metadata:organization,
    workers_read:tenantScope,brokers_read:tenantScope,quota_read:tenantScope,usage_read:tenantScope,
    memberships_read:organization,configuration_read:tenantScope});
  return ctx;
}
test("identity and administration triggers: pointer, Enter, focus transfer and item selection",async t=>{
  const data=identity();
  data.contexts=[context(),admin()];
  const visits=[];
  t.mock.method(globalThis,"fetch",async path=>{
    visits.push(path);
    if(path==="/api/v1/human/identity")return Response.json(data);
    if(path==="/api/v1/human/suite/approvals-feed")return Response.json({items:[],sources:[],total_pending:0});
    return Response.json({},{status:404});
  });
  const ui=await renderComponent(".","App",{},"fr");
  t.after(()=>ui.close());
  const find=name=>ui.nodes.find(n=>typeof n[name]==="function");
  await ui.do(()=>{void find("onLocalLogin").onLocalLogin("fixture");});
  await ui.do();
  await ui.do(()=>find("onRefreshIdentity").onSelect(admin()));
  for(const [id,panel] of [["header-identity-trigger","header-identity-dropdown-content"],["nav-admin-menu","nav-admin-dropdown-content"]]){
    const el=hostElement(ui.host,id);
    assert.ok(el,id);
    assert.equal(el.getAttribute("aria-expanded"),"false");
    await ui.do(()=>props(el).onPointerDown({button:0,ctrlKey:false,preventDefault(){}}));
    assert.equal(el.getAttribute("aria-expanded"),"true");
    let focused=0,prevented=0;
    const container={querySelector:()=>({focus:()=>focused++})};
    const e={key:"Tab",target:container,currentTarget:container,preventDefault:()=>prevented++};
    ui.get(panel).onFocus(e);
    ui.get(panel).onKeyDown(e);
    assert.deepEqual([focused,prevented],[2,1]);
    await ui.do(()=>props(el).onKeyDown({key:"Enter",preventDefault(){}}));
    assert.equal(el.getAttribute("aria-expanded"),"false");
  }
  for(const [name,path] of Object.entries({usage:"usage",configuration:"configuration",memberships:"users",supervision:"supervision",providers:"providers",policies:"policies",simulator:"simulator"})){
    await ui.do(()=>ui.get("nav-admin-"+name).onSelect());
    assert.equal(window.location.pathname,"/"+path);
  }
  const theme=document.documentElement.dataset.theme;
  await ui.do(()=>ui.get("identity-menu-theme-toggle").onSelect());
  assert.notEqual(document.documentElement.dataset.theme,theme);
  await ui.do(()=>ui.get("identity-menu-palette-btn").onSelect());
  const palette=ui.nodes.find(n=>Array.isArray(n.actions));
  assert.equal(palette.open,true);
  await ui.do(()=>palette.onClose());
  await ui.do(()=>ui.get("identity-menu-tour-btn").onSelect());
  const tour=ui.nodes.find(n=>n.productKey==="ai-guard");
  assert.equal(tour.isOpen,true);
  await ui.do(()=>tour.onClose());
  await ui.do(()=>ui.get("switch-context-personal").onSelect());
  assert.equal(window.location.pathname,"/workspaces");
  await ui.do(()=>ui.get("switch-context-administration").onSelect());
  assert.equal(window.location.pathname,"/overview");
  await ui.do(()=>ui.get("header-signout-btn").onClick());
  assert.equal(window.location.pathname,"/login");
});

test("context chooser: select each mode, refresh, open the workspace, handle an empty profile",async t=>{
  const data=identity();
  data.contexts=[context(),admin()];
  const chosen=[];
  const ui=await renderView("ContextsView",{identity:data,loading:false,error:null,activeContextId:null,
    onSelect:c=>chosen.push(c.mode),onOpenUnleashDirect:c=>chosen.push(c.id),
    onBootstrapAndOpenUnleash:()=>chosen.push("first"),onRefreshIdentity:()=>chosen.push("refresh")},"fr");
  t.after(()=>ui.close());
  const click=id=>ui.do(()=>ui.get(id).onClick());
  await click("context-enter-personal");
  await click("context-enter-administration");
  await click("context-refresh-btn");
  await click("context-open-unleash-personal");
  assert.deepEqual(chosen,["personal","administration","refresh","context-a"]);
  await ui.change({identity:{...data,contexts:[]}});
  await click("contexts-create-unleash-btn");
  await click("contexts-refresh-btn");
  assert.deepEqual(chosen.slice(-2),["first","refresh"]);
});

test("command palette: arrow, Enter, text search, no match and explicit click",async t=>{
  const selected=[];
  const actions=["Journal","Bureau","Atelier"].map((label,i)=>({id:String(i),label,group:"Aller",onSelect:()=>selected.push(label)}));
  const ui=await renderComponent("components","CommandPaletteModal",{open:true,actions,onClose:()=>selected.push("fermer")},"fr");
  t.after(()=>ui.close());
  const key=(value,ime=false)=>ui.do(()=>ui.get("palette-search-input").onKeyDown({key:value,nativeEvent:{isComposing:ime},preventDefault(){}}));
  const type=value=>ui.do(()=>ui.get("palette-search-input").onChange({target:{value}}));
  await key("ArrowDown");
  await key("Enter",true);
  assert.equal(selected.length,0);
  await key("Enter");
  assert.deepEqual(selected,["fermer","Bureau"]);
  await type("impossible");
  await key("Enter");
  assert.equal(selected.length,2);
  assert.equal(ui.get("palette-count-bar"),undefined);
  await type("atel");
  await ui.do(()=>ui.get("palette-action-2").onClick());
  assert.deepEqual(selected.slice(-2),["fermer","Atelier"]);
  await ui.do(()=>ui.get("command-palette-modal").onClose());
  assert.equal(selected.at(-1),"fermer");
});

test("the Suite menu lists lane destinations, returns to the portal and opens the inbox",async t=>{
  const opens=[];
  window.location=new URL("https://ai-guard.airgap.demo.ovpt.ai/");
  const ui=await renderComponent("components/suite","OvptAppSwitcher",{currentApp:"ai-guard",t:(k,p)=>translateMessage("fr",k,p),pendingTotal:105,pendingByApp:{dam:2},onOpenSuiteInbox:()=>opens.push("inbox")},"fr");
  t.after(()=>ui.close());
  const click=id=>ui.do(()=>ui.get(id).onClick());
  for(const app of ["dam","hector","scribe","aifm","unleash"]){
    await click("ovpt-app-switcher-trigger");
    const id="ovpt-suite-app-"+app;
    assert.equal(new URL(ui.get(id).href).hostname,app+".airgap.demo.ovpt.ai");
    await click(id);
    assert.equal(ui.get("ovpt-app-switcher-menu"),undefined);
  }
  await click("ovpt-app-switcher-trigger");
  assert.equal(ui.get("ovpt-suite-portal-link").href,"https://demo.ovpt.ai");
  await click("ovpt-suite-portal-link");
  await click("ovpt-app-switcher-trigger");
  await click("ovpt-suite-open-inbox-btn");
  assert.deepEqual(opens,["inbox"]);
});
test("overview launches the simulator callback",async t=>{
  const called=[];
  const ui=await renderView("OverviewView",{api:{summary:async win=>makeSummary(win,"2026-12-30T12:00:00Z"),
    guardTelemetry:async()=>null,pendingApprovals:async()=>({items:[]})},context:admin(),refreshSignal:0,
    onOpenSimulator:()=>called.push("simulator"),onNavigate(){},onAccessDoubt(){},onboardingDismissed:true},"fr");
  t.after(()=>ui.close());
  await ui.do(()=>ui.get("open-action-simulator").onClick());
  assert.deepEqual(called,["simulator"]);
});

test("the Journal server result opens its own simulator target and dismisses inspection",async t=>{
  const {event,page}=await import("./human-fixtures.mjs");
  const calls=[];
  const selected=event("metadata","dossier-rapport");
  const api={recentEvents:async()=>page("context-a",[],{view:"metadata",live_cursor:null}),
    events:async()=>page("context-a",[selected],{view:"metadata"})};
  const ctx=admin();
  ctx.operations=catalogue({events_read_metadata:organization});
  const ui=await renderView("JournalView",{api,context:ctx,refreshSignal:0,onOpenSimulator:id=>calls.push(id)},"fr");
  t.after(()=>ui.close());
  await ui.do(()=>{void ui.get("m321-journal-server-submit").onClick();});
  await ui.do(()=>ui.get("journal-btn-inspect-item-0").onClick());
  assert.ok(ui.get("m321-journal-drawer-bridges"));
  await ui.do(()=>ui.get("m321-journal-drawer-simulator").onClick());
  assert.deepEqual(calls,["dossier-rapport"]);
  assert.equal(ui.get("m321-journal-drawer-bridges"),undefined);
});
test("the list opens the full simulator while a modified click keeps ordinary link behaviour",async t=>{
  const ctx=admin();
  ctx.operations=catalogue({egress_policies_read:organization});
  const api={egressPolicies:async()=>({version:1,items:[],evaluated_at:"2026-12-30T12:00:00Z"}),
    resources:async()=>({items:[],next_cursor:null})};
  const calls=[];
  const ui=await renderView("EgressView",{api,context:ctx,capabilities:null,refreshSignal:0,onOpenFullSimulator:v=>calls.push(v)},"fr");
  t.after(()=>ui.close());
  const link=ui.get("egress-open-full-simulator");
  assert.equal(ui.get("egress-inline-simulator-disclosure").tag,"details");
  assert.equal(link.href,"/simulator");
  let prevented=0;
  const click=ctrlKey=>ui.do(()=>link.onClick({ctrlKey,preventDefault:()=>prevented++,stopPropagation(){}}));
  await click(true);
  assert.equal(calls.length,0);
  assert.equal(prevented,0);
  await click(false);
  assert.equal(calls.length,1);
  assert.equal(prevented,1);
});
