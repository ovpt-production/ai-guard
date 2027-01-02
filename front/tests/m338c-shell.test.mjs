import {test} from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {identity,context,catalogue,organization,tenantScope} from "./human-fixtures.mjs";

// Exercise the private shell through the product React host. Child pages are
// stubs so we can independently check what the router hands to each of them.
const fixture=new URL("./r2-view-harness.mjs",import.meta.url).href;
const hook=registerHooks({load(url,c,next) {
  const r=next(url,c);
  if(url!==fixture)return r;
  const source=Buffer.from(r.source).toString()
    .replace("function ensureDomHost()","export function ensureDomHost()")
    .replace("const noopToast = {", "const noopToast = { clear(){}, info(){},")
    .replace("fullCompiled.set(path, compileFunction(outputText,", 'fullCompiled.set(path, compileFunction(outputText+(path.endsWith("/App")?"\\nexports.App = WorkspaceApp;":""),');
  return {...r,source};
}});
const {renderComponent,ensureDomHost}=await import(fixture);
hook.deregister();
ensureDomHost();
globalThis.HTMLElement=document.body.constructor;
HTMLElement.prototype.closest=()=>null;
document.documentElement.dataset={};
document.getElementById=()=>null;
document.querySelector=()=>null;
document.querySelectorAll=()=>[];

function admin() {
  const ctx=context("office-admin","administration");
  ctx.operations=catalogue({summary_read:tenantScope,resources_read:organization,events_read_metadata:organization,
    workers_read:tenantScope,brokers_read:tenantScope,quota_read:tenantScope,usage_read:tenantScope,
    memberships_read:organization,configuration_read:tenantScope});
  return ctx;
}
async function shell(t,contexts,initial="/login") {
  const callbacks=new Map(), transitions=[], requests=[];
  const listeners={get:key=>event=>{for(const fn of callbacks.get(key)??[])fn(event);}};
  const data=identity();
  data.contexts=contexts;
  window.location=new URL(initial,"https://ai-guard.cloud.demo.ovpt.ai");
  const visit=(view,title,path)=>{window.location=new URL(path,window.location);transitions.push(window.location.pathname);};
  window.history={pushState:visit,replaceState:visit};
  window.addEventListener=(k,cb)=>{if(!callbacks.has(k))callbacks.set(k,new Set());callbacks.get(k).add(cb);};
  window.removeEventListener=(k,cb)=>callbacks.get(k)?.delete(cb);
  t.mock.method(globalThis,"fetch",async path=>{
    requests.push(path);
    if(path==="/api/v1/human/identity")return Response.json(data);
    if(path==="/api/v1/human/suite/approvals-feed")return Response.json({items:[],sources:[],total_pending:0});
    return Response.json({},{status:404});
  });
  const ui=await renderComponent(".","App",{},"fr");
  t.after(async()=>{listeners.get("beforeunload")?.();await ui.close();});
  const get=id=>ui.get(id);
  const component=key=>ui.nodes.find(n=>typeof n[key]==="function");
  const click=(id,fn="onClick")=>ui.do(()=>{assert.ok(get(id),id);get(id)[fn]();});
  const login=async()=>{
    const props=component("onLocalLogin");
    assert.ok(props);
    await ui.do(()=>{void props.onLocalLogin("fixture");});
    await ui.do();
    assert.ok(requests.includes("/api/v1/human/identity"));
  };
  return {ui,get,component,click,login,transitions,requests,listeners};
}

test("anonymous to personal to signed out: one context, direct route and mobile drawer",async t=>{
  const {ui,get,component,click,login,transitions}=await shell(t,[context()]);
  const loginProps=component("onLocalLogin");
  await ui.do(()=>loginProps.onToggleTheme());
  assert.equal(component("onLocalLogin").dark,!loginProps.dark);
  await login();
  assert.equal(transitions.at(-1),"/workspaces");
  assert.ok(get("nav-sessions"));
  assert.equal(get("nav-approvals"),undefined);
  await click("mobile-menu-open");
  assert.equal(get("mobile-nav-drawer").open,true);
  await click("app-btn-button-item-sessions");
  assert.equal(get("mobile-nav-drawer").open,false);
  await click("header-signout-btn");
  assert.ok(component("onLocalLogin"));
  assert.equal(transitions.at(-1),"/login");
});

test("desktop and mobile route actions, palette, tour and context switching",async t=>{
  const {ui,get,component,click,login,transitions,listeners}=await shell(t,[context(),admin()]);
  await login();
  assert.equal(transitions.at(-1),"/contexts");
  await ui.do(()=>component("onRefreshIdentity").onSelect(admin()));
  assert.equal(transitions.at(-1),"/overview");
  for(const [cmd,path] of Object.entries({sessions:"workspaces",approvals:"approvals",egress:"egress",journal:"audit",overview:"overview"})){
    await click("nav-"+cmd);
    assert.equal(window.location.pathname,"/"+path);
    assert.equal(get("nav-"+cmd)["aria-current"],"page");
  }
  for(const [cmd,path] of Object.entries({supervision:"supervision",memberships:"users",usage:"usage",configuration:"configuration",policies:"policies",providers:"providers",simulator:"simulator"})){
    await click("mobile-menu-open");
    await click("app-btn-button-item-2-"+cmd);
    assert.equal(window.location.pathname,"/"+path);
    assert.equal(get("mobile-nav-drawer").open,false);
  }
  await ui.do(()=>listeners.get("keydown")({key:"k",ctrlKey:true,preventDefault(){}}));
  const palette=ui.nodes.find(n=>Array.isArray(n.actions));
  assert.ok(palette?.open);
  await ui.do(()=>palette.onClose());
  await click("header-tour-btn");
  assert.equal(ui.nodes.find(n=>n.productKey==="ai-guard").isOpen,true);
  await ui.do(()=>ui.nodes.find(n=>n.productKey==="ai-guard").onClose());
  await click("quick-mode-switch-btn");
  assert.equal(window.location.pathname,"/workspaces");
  await click("header-open-contexts","onSelect");
  assert.equal(window.location.pathname,"/contexts");
  await click("identity-menu-signout-btn","onSelect");
  assert.equal(window.location.pathname,"/login");
});

test("M338-AIG-C004 | after local login a missing route remains reproducible by F5",async t=>{
  const {get,login}=await shell(t,[context()],"/dossier-introuvable");
  await login();
  assert.ok(get("route-not-found"));
  assert.equal(window.location.pathname,"/dossier-introuvable");
});

test("M338-AIG-C005 | each switcher option identifies its own workspace when two share a mode",async t=>{
  const {ui,login}=await shell(t,[context(),context("context-b"),admin()]);
  await login();
  const selectors=ui.nodes.map(n=>n["data-testid"]).filter(id=>id?.startsWith("switch-context-"));
  assert.equal(selectors.length,3);
  assert.equal(new Set(selectors).size,selectors.length);
});

test("M338-AIG-C006 | direct Unleash landing preserves the caller, document context and language",async t=>{
  const {login}=await shell(t,[context()],"/launch/unleash?from=dam&ws=finance&lang=en");
  await login();
  assert.equal(window.location.pathname,"/launch/unleash");
  assert.deepEqual(Object.fromEntries(window.location.searchParams),{from:"dam",ws:"finance",lang:"en"});
});

test("history navigation, refresh, language and theme changes, overlays and return home",async t=>{
  const {ui,get,login,click,listeners,requests}=await shell(t,[admin()]);
  await login();
  const back=path=>ui.do(()=>{window.location=new URL(path,window.location);listeners.get("popstate")();});
  await back("/inconnue");
  assert.ok(get("route-not-found"));
  await click("route-not-found-home");
  assert.equal(window.location.pathname,"/overview");
  await back("/journal");
  assert.equal(window.location.pathname,"/audit");
  await click("header-brand-btn");
  assert.equal(window.location.pathname,"/overview");
  assert.equal(get("identity-menu-lang-option-en"),undefined);
  await click("identity-menu-lang-toggle","onSelect");
  assert.equal(document.documentElement.lang,"en");
  await click("identity-menu-lang-toggle","onSelect");
  assert.equal(document.documentElement.lang,"fr");
  const current=document.documentElement.dataset.theme;
  await click("header-theme-toggle");
  assert.notEqual(document.documentElement.dataset.theme,current);
  await click("mobile-menu-open");
  await click("mobile-theme-toggle");
  assert.equal(document.documentElement.dataset.theme,current);
  const number=()=>requests.filter(p=>p.endsWith("/capabilities")).length;
  const before=number();
  await click("nav-refresh-btn");
  await click("mobile-menu-open");
  await click("mobile-refresh-btn");
  assert.equal(number(),before+2);
  await click("mobile-menu-open");
  await click("mobile-palette-btn");
  assert.equal(get("mobile-nav-drawer").open,false);
  const palette=ui.nodes.find(n=>Array.isArray(n.actions));
  assert.ok(palette.open);
  await ui.do(()=>palette.onClose());
  await click("mobile-menu-open");
  await click("mobile-tour-btn");
  const tour=ui.nodes.find(n=>n.productKey==="ai-guard");
  assert.equal(tour.activeRole,"admin");
  assert.equal(tour.isOpen,true);
  await ui.do(()=>tour.onClose());
  await click("mobile-menu-open");
  await click("mobile-health-btn");
  assert.equal(ui.nodes.find(n=>n.onOpenExternalChange)?.openExternal,true);
});

test("links to known views preserve the active context, language and search across local sign-in",async t=>{
  const {ui,login,get,click,listeners}=await shell(t,[context(),admin()],"/audit?ws=finance&lang=en");
  await login();
  assert.equal(get("nav-journal")["aria-current"],"page");
  assert.equal(window.location.searchParams.get("ws"),"finance");
  assert.equal(window.location.searchParams.get("lang"),"en");
  await click("header-palette-btn");
  const palette=ui.nodes.find(n=>Array.isArray(n.actions));
  assert.ok(palette?.open);
  const simulate=palette.actions.find(a=>a.id==="open-simulator");
  await ui.do(()=>{simulate.onSelect();palette.onClose();});
  assert.equal(window.location.pathname,"/simulator");
  await click("identity-menu-refresh-btn","onSelect");
  await click("identity-menu-health-btn","onSelect");
  const health=ui.nodes.find(n=>n.onOpenExternalChange);
  assert.equal(health.openExternal,true);
  await ui.do(()=>health.onOpenConfiguration());
  assert.equal(window.location.pathname,"/configuration");
  await ui.do(()=>listeners.get("keydown")({key:"K",metaKey:true,preventDefault(){}}));
  assert.ok(ui.nodes.some(n=>Array.isArray(n.actions)&&n.open));
});

test("cancel opening a workspace, come back to its details and exit to contexts",async t=>{
  const {ui,login,get,component,click}=await shell(t,[context(),admin()],"/workspaces");
  await login();
  if(!get("nav-sessions")) await ui.do(()=>component("onRefreshIdentity").onSelect(context()));
  const workspaces=component("onOpenWorkspaceLaunch");
  const id="00000000-0000-4000-8000-000000000001";
  await ui.do(()=>workspaces.onOpenWorkspaceDetail(id));
  assert.equal(window.location.pathname,"/workspaces/"+id);
  await ui.do(()=>component("onOpenWorkspaceLaunch").onOpenWorkspaceLaunch(id));
  assert.equal(window.location.pathname,"/workspaces/"+id+"/launch");
  await ui.do(()=>ui.nodes.find(n=>n.workspaceId===id && n.onBack).onBack());
  assert.equal(window.location.pathname,"/workspaces");
  await click("header-open-contexts","onSelect");
  assert.equal(window.location.pathname,"/contexts");
});
