import {test} from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {identity,context,catalogue,organization,tenantScope,uuid,secondUuid,errorResponse} from "./human-fixtures.mjs";
import {parseHumanCapabilities} from "../src/capabilities-model.ts";

// Keep the real application and error boundary. Page adapters collect the
// callbacks the container gives to its children. The transport is local only.
const harness=new URL("./r2-view-harness.mjs",import.meta.url).href;
const override=registerHooks({load(url,c,next){
 const r=next(url,c);if(url!==harness)return r;
 const suffix='\nexports.App = props => props.fixtureBoundary ? require("react").createElement(ViewErrorBoundary, props.fixtureBoundary, require("react").createElement(props.Child)) : WorkspaceApp();';
 const source=Buffer.from(r.source).toString()
  .replace("const root = createRootFn(host);",'const root = createRootFn(host,{onCaughtError(error){if(error.message!=="fixture indisponible")throw error;}});')
  .replace("function ensureDomHost()","export function ensureDomHost()")
  .replace("const noopToast = {","export const noopToast = {clear(){},info(){},")
  .replace("fullCompiled.set(path, compileFunction(outputText,", 'fullCompiled.set(path, compileFunction(outputText+(path.endsWith("/App")?'+JSON.stringify(suffix)+':""),');
 return {...r,source};
}});
const {renderComponent,ensureDomHost,textOf,noopToast}=await import(harness);
override.deregister();ensureDomHost();
globalThis.HTMLElement=document.body.constructor;
HTMLElement.prototype.closest=()=>null;HTMLElement.prototype.scrollIntoView=()=>{};
document.documentElement.dataset={};document.getElementById=()=>null;document.querySelector=()=>null;document.querySelectorAll=()=>[];

const current="2027-01-01T10:00:00Z";
const capabilities=(governance=true)=>({version:1,evaluated_at:current,deployment_mode:"local_compose",caller_role:"admin",
 caller_capabilities:["read_metadata"],features:{guard_v1_enabled:true,aifm_mode2_enabled:true,persistent_sessions_enabled:true,
  multi_tenant_enabled:false,kubernetes_enabled:false,ai_assistant_enabled:false,ai_assistant_provider_label:null,
  enterprise_governance_enabled:governance},
 decision_engine:{kind:"rust_rules",label:"Standard",selection_source:"default"},
 catalog:{security_presets:[],known_hosts:[],worker_images:[],ai_providers:[],action_kinds:[],tenants:[],roles:[]},
 read_receipt:{request_id:uuid,audit_event_id:secondUuid,received_at:current}});
const offered=["granted","organization","available"];
function admin(id="office-admin"){
 const ctx=context(id,"administration");
 ctx.operations=catalogue({summary_read:tenantScope,resources_read:organization,events_read_metadata:organization,
 workers_read:tenantScope,brokers_read:tenantScope,quota_read:tenantScope,usage_read:tenantScope,memberships_read:organization,
 configuration_read:tenantScope,launch_approve:offered,egress_policies_read:organization});
 return ctx;
}
async function shell(t,{contexts=[admin()],initial="/login",transport,governance=true}={}){
 const changes=[],requests=[],events=new EventTarget();
 const data=identity();data.contexts=contexts;
 window.location=new URL(initial,"https://ai-guard.cloud.demo.ovpt.ai");
 const visit=(view,title,path)=>{window.location=new URL(path,window.location);changes.push(window.location.pathname);};
 window.history={pushState:visit,replaceState:visit};
 window.addEventListener=events.addEventListener.bind(events);window.removeEventListener=events.removeEventListener.bind(events);
 window.dispatchEvent=events.dispatchEvent.bind(events);
 const caps=capabilities(governance);
 assert.equal(parseHumanCapabilities(caps).features.enterprise_governance_enabled,governance);
 t.mock.method(globalThis,"fetch",async path=>{
  requests.push(path);
  const local=transport?.(path,requests);if(local)return await local;
  if(path==="/api/v1/human/identity")return Response.json(data);
  if(path==="/api/v1/human/capabilities")return Response.json(caps);
  if(path==="/api/v1/human/suite/approvals-feed")return Response.json({items:[],sources:[{app:"scribe",total_pending:2},{app:"ai-guard",total_pending:3}],total_pending:5});
  return Response.json({},{status:404});
 });
 const ui=await renderComponent(".","App",{},"fr");
 t.after(async()=>{events.dispatchEvent(new Event("beforeunload"));await ui.close();});
 const get=id=>{const n=ui.get(id);assert.ok(n,"Expected control "+id);return n;};
 const part=key=>{const n=ui.nodes.find(x=>typeof x[key]==="function");assert.ok(n,"Expected callback "+key);return n;};
 const act=(id,fn="onClick")=>ui.do(()=>get(id)[fn]());
 const back=path=>ui.do(()=>{visit(null,"",path);events.dispatchEvent(new Event("popstate"));});
 const invoke=(key,...args)=>ui.do(()=>part(key==="onSelect"?"onRefreshIdentity":key)[key](...args));
 const command=async id=>{await act("header-palette-btn");const palette=ui.nodes.find(n=>n.open&&Array.isArray(n.actions));
  const cmd=palette.actions.find(n=>n.id===id);assert.ok(cmd,id);await ui.do(()=>{cmd.onSelect();palette.onClose();});};
 await invoke("onLocalLogin","fixture");await ui.do();
 assert.ok(requests.includes("/api/v1/human/identity"));assert.ok(!ui.nodes.some(n=>n.onLocalLogin),"fixture identity accepted");
 return {ui,get,part,act,back,requests,changes,invoke,command};
}
test("D • navigation d’administration, cible de supervision, retour sans cible et conservation de la recherche de flotte",async t=>{
 const {ui,part,act,invoke,requests}=await shell(t);
 const target={kind:"worker",id:secondUuid};
 await invoke("onNavigate","supervision",target);
 assert.equal(window.location.pathname,"/supervision");assert.deepEqual(part("onSearchChange").initialTarget,target);
 await invoke("onSearchChange","Atelier terrain");await invoke("onNavigate","journal");assert.equal(window.location.pathname,"/audit");
 await act("nav-admin-supervision","onSelect");assert.equal(part("onSearchChange").initialSearch,"Atelier terrain");
 assert.equal(part("onSearchChange").initialTarget,undefined);
 await act("nav-admin-usage","onSelect");
 const original=part("onNavigationChange").navigation;
 const next={...original,limit:25,cursors:[null,"page-2"]};await invoke("onNavigationChange",next);
 await invoke("onNavigate","memberships");assert.equal(window.location.pathname,"/users");
 await invoke("onContextChanged");assert.equal(requests.filter(p=>p.endsWith("/identity")).length,2);
 await invoke("onNavigate","usage");assert.deepEqual(part("onNavigationChange").navigation,next);
 await invoke("onNavigate","sessions");assert.equal(window.location.pathname,"/workspaces");
 await invoke("onOpenWorkspaceDetail",uuid);assert.equal(part("onOpenWorkspaceDetail").selectedWorkspaceId,uuid);
 await invoke("onBackToWorkspaces");assert.equal(window.location.pathname,"/workspaces");
 await invoke("onNavigate","/providers?q=haiku");assert.equal(part("onSuiteResolved").inboundQuery,"haiku");
});
test("D • annonce de la file partielle, du zéro, des entrées illisibles et du total par application de la suite",async t=>{
 const {ui,get,part,act,invoke}=await shell(t);
 const badge=()=>textOf(get("nav-approvals"));
 const initial=badge();
 await invoke("onPendingApprovalsState",{count:2,malformedCount:1});assert.equal(badge(),initial+"2+");
 await act("nav-approvals");
 await invoke("onApprovalsStateChange",{count:0,malformedCount:2});assert.equal(badge(),initial+"!");
 await invoke("onApprovalsStateChange",{count:null,malformedCount:0,error:true});assert.equal(badge(),initial+"!");
 await invoke("onApprovalsStateChange",{count:0,malformedCount:0});assert.equal(badge(),initial);
 const suite=part("onOpenSuiteInbox");assert.deepEqual(suite.pendingByApp,{scribe:2,"ai-guard":3});
 await invoke("onOpenSuiteInbox");assert.equal(window.location.search,"?tab=suite");
 await invoke("onOpenSimulator");assert.equal(window.location.pathname,"/simulator");
 await invoke("onSimulated");await act("nav-overview");assert.equal(part("onDismissOnboarding").hasSimulatedAction,true);
});
test("D • raccourci de contenu principal, état d’accueil, relecture et modes du tour guidé",async t=>{
 const {ui,get,part,act,invoke,command,changes}=await shell(t);
 const elem=document.createElement("main"),scrolls=[];elem.scrollIntoView=x=>scrolls.push(x);
 const n=changes.length;
 t.mock.method(document,"getElementById",id=>id==="main-content"?elem:null);
 let prevented=false;
 await ui.do(()=>get("skip-to-main").onClick({preventDefault(){prevented=true;}}));
 assert.equal(prevented,true);assert.equal(document.activeElement,elem);assert.deepEqual(scrolls,[{block:"start"}]);assert.equal(changes.length,n);
 await invoke("onDismissOnboarding");assert.equal(part("onDismissOnboarding").onboardingDismissed,true);
 const initial=part("onDismissOnboarding").refreshSignal;
 await act("identity-menu-refresh-btn","onSelect");assert.equal(part("onDismissOnboarding").refreshSignal,initial+1);
 const tour=()=>ui.nodes.find(x=>x.productKey==="ai-guard");
 await invoke("onStartTour");assert.equal(tour().activeRole,"admin");assert.equal(tour().isOpen,true);await ui.do(()=>tour().onClose());
 await command("guided-tour");assert.equal(tour().isOpen,true);await ui.do(()=>tour().onClose());assert.equal(tour().isOpen,false);
 await command("toggle-lang");assert.equal(document.documentElement.lang,"en");await command("toggle-lang");assert.equal(document.documentElement.lang,"fr");
 const theme=document.documentElement.dataset.theme;await command("toggle-theme");assert.notEqual(document.documentElement.dataset.theme,theme);
 await command("toggle-theme");assert.equal(document.documentElement.dataset.theme,theme);
});
test("D • palette, état et fermeture d’un assistant de provisionnement, indicateurs, entrées ciblées des demandes et bascule de contexte",async t=>{
 const {ui,get,part,act,invoke,command}=await shell(t,{contexts:[admin(),context()]});
 await invoke("onSelect",admin());
 await command("nav-sessions");assert.equal(window.location.pathname,"/workspaces");
 await invoke("onOpenProvisionWizard");assert.equal(part("onProvisioned").open,true);await ui.do(()=>part("onProvisioned").onClose());
 await command("m321-provision-workspace");assert.equal(part("onProvisioned").open,true);
 const ref=part("onOpenProvisionWizard").refreshSignal;await invoke("onProvisioned");assert.equal(part("onOpenProvisionWizard").refreshSignal,ref+1);
 await ui.do(()=>part("onProvisioned").onClose());await command("open-health");assert.equal(part("onOpenExternalChange").openExternal,true);
 await invoke("onOpenExternalChange",false);assert.equal(part("onOpenExternalChange").openExternal,false);
 await command("m321-suite-inbox");assert.equal(window.location.pathname+window.location.search,"/approvals?tab=suite");
 await command("m321-quick-toggle-mode");assert.equal(window.location.pathname,"/workspaces");
 await command("switch-ctx");assert.equal(window.location.pathname,"/contexts");
});
test("D • les raccourcis administration ouvrent la configuration ou le retour lorsque le stockage ne fournit pas les modèles",async t=>{
 const {get,act,back}=await shell(t,{governance:false});
 get("nav-admin-storage-note");await back("/providers");get("enterprise-governance-storage-unavailable");
 await act("storage-unavailable-config-btn");assert.equal(window.location.pathname,"/configuration");
 await back("/policies");get("enterprise-governance-storage-unavailable");
 await act("storage-unavailable-return-btn");assert.equal(window.location.pathname,"/overview");
});
test("D • suspension des lectures, tentative sans résultat puis nouvelle sonde unique et rafraîchissement du tableau de bord",async t=>{
 let caps=0,probes=0;
 const {ui,get,act,part}=await shell(t,{transport:path=>{
  if(path.endsWith("/capabilities")&&++caps===1)return errorResponse(429,"audit_read_budget_exhausted","contact_operator");
  if(path.endsWith("/identity")&&++probes===2)return errorResponse(503,"audit_unavailable","contact_operator");
 }});
 const probe=async()=>{const id="read-budget-operator-retry";assert.equal(get(id).loading,false);
  await act(id);
  for(let turn=0;turn<15 && ui.get(id)?.loading;turn++)await ui.do();
  assert.ok(!ui.get(id)?.loading,"the manual attempt settled");
 };
 get("read-budget-banner");assert.equal(part("onDismissOnboarding").hideBudgetBanner,true);
 await probe();get("read-budget-banner");assert.equal(probes,2);
 await probe();assert.equal(probes,3);assert.ok(!ui.get("read-budget-banner"));
 assert.equal(part("onDismissOnboarding").hideBudgetBanner,false);assert.equal(caps,2);
});
test("M338-AIG-D015 • une adresse explicite du simulateur doit prendre le pas sur l’ancienne cible transmise par la vue précédente",async t=>{
 const {ui,part,act,invoke,back}=await shell(t);
 await act("nav-journal");await invoke("onOpenSimulator","  equipe-a.invalid  ");
 assert.equal(part("onSimulated").initialTarget,"equipe-a.invalid");
 await act("nav-overview");await back("/simulator?domain=equipe-b.invalid");
 assert.equal(window.location.searchParams.get("domain"),"equipe-b.invalid");
 assert.equal(part("onSimulated").initialTarget,"equipe-b.invalid");
});
test("M338-AIG-D016 • le raccourci du journal ne doit pas réactiver un ancien filtre de la vue précédente",async t=>{
 const first=admin("team-one"),second=admin("team-two");
 const {ui,part,act,invoke,command}=await shell(t,{contexts:[first,second]});
 await invoke("onSelect",first);await act("nav-egress");await invoke("onOpenJournal","  équipement A  ");
 assert.equal(part("onOpenSimulator").inboundQuery,"équipement A");
 await command("switch-ctx");await invoke("onSelect",second);
 assert.equal(part("onDismissOnboarding").context.id,"team-two");await act("nav-journal");assert.equal(window.location.search,"");
 assert.equal(part("onOpenSimulator").inboundQuery,null);
});
test("D • un panneau en erreur doit pouvoir fermer et une vue en erreur doit recharger après avoir perdu le rendu",async t=>{
 let fail=true,retries=0,closes=0;
 const Child=()=>{if(fail)throw new Error("fixture indisponible");return "Vue chargée";};
 const normal={resetKey:"A",locale:"fr",onRetry:()=>{retries++;fail=false;}};
 const ui=await renderComponent(".","App",{fixtureBoundary:normal,Child},"fr");t.after(()=>ui.close());
 assert.ok(ui.get("view-error-boundary"));assert.ok(!ui.get("view-error-dismiss-btn"));
 await ui.do(()=>ui.get("view-error-retry-btn").onClick());assert.match(ui.text,/Vue chargée/);assert.equal(retries,1);
 fail=true;await ui.change({fixtureBoundary:{...normal,compact:true,onDismiss(){closes++;fail=false;}}});
 assert.ok(ui.get("modal-error-boundary"));await ui.do(()=>ui.get("view-error-dismiss-btn").onClick());
 assert.equal(closes,1);assert.equal(retries,1);assert.match(ui.text,/Vue chargée/);
 fail=true;await ui.change({fixtureBoundary:normal});assert.match(ui.text,/r[ée]essayer/i);
 fail=false;await ui.change({fixtureBoundary:{...normal,resetKey:"C"}});assert.match(ui.text,/Vue chargée/);
});
test("D • la navigation clavier cible le premier titre visible, puis le titre générique si le titre de vue est masqué",async t=>{
 const {act}=await shell(t);
 const root=document.createElement("main"),hidden=document.createElement("h1"),visible=document.createElement("h1"),other=document.createElement("h1");
 hidden.setAttribute("aria-hidden","true");root.querySelectorAll=q=>q==="h1"?[hidden,other]:[hidden,visible];
 t.mock.method(document,"getElementById",id=>id==="main-content"?root:null);
 await act("nav-approvals");assert.equal(document.activeElement,visible);assert.equal(visible.getAttribute("tabindex"),"-1");
 visible.setAttribute("hidden","");await act("nav-journal");assert.equal(document.activeElement,other);
 other.setAttribute("inert","");await act("nav-overview");assert.equal(document.activeElement,root);
});
test("D • palette personnelle, ouverture unique de l’assistant de sessions puis changement d’espace",async t=>{
 const personal=context();personal.operations=catalogue({resources_read:["granted","own_and_shared"],
  session_launch_prepare:["granted","own_and_shared","available"],session_launch:["granted","own_and_shared","available"]});
 const {ui,part,command,invoke}=await shell(t,{contexts:[personal,admin()]});
 await invoke("onSelect",personal);await command("open-session-wizard");
 assert.equal(part("onClearAutoOpenWizard").autoOpenWizard,true);
 await invoke("onClearAutoOpenWizard");assert.equal(part("onClearAutoOpenWizard").autoOpenWizard,false);
 await invoke("onSwitchContexts");assert.equal(window.location.pathname,"/contexts");
});
test("D • un lien direct sans historique de sélection fournit le domaine du simulateur",async t=>{
 const {part,act,invoke,back}=await shell(t);
 await back("/simulator?domain=equipe-b.invalid");assert.equal(part("onSimulated").initialTarget,"equipe-b.invalid");
 await act("nav-overview");await invoke("onOpenSimulator");assert.equal(part("onSimulated").initialTarget,null);
 await act("nav-journal");assert.equal(part("onOpenSimulator").inboundQuery,null);
});
test("D • après un changement de contexte, un ancien compteur de demandes ne doit pas remplacer celui de l’espace suivant",async t=>{
 const first=admin("team-one"),second=admin("team-two");second.tenant_id="team-two";
 const {ui,get,part,invoke,command}=await shell(t,{contexts:[first,second]});
 await invoke("onSelect",first);const old=part("onPendingApprovalsState").onPendingApprovalsState;
 await ui.do(()=>old({count:5,malformedCount:0}));assert.match(textOf(get("nav-approvals")),/5$/);
 await command("switch-ctx");await invoke("onSelect",second);
 await invoke("onPendingApprovalsState",{count:2,malformedCount:0});
 await ui.do(()=>old({count:7,malformedCount:0}));
 assert.match(textOf(get("nav-approvals")),/2$/);
});
