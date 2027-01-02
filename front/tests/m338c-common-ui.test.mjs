import {test} from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {resolveOvptSuiteContext,parseSuiteInboundContext} from "../src/components/suite/ovptSuiteContext.ts";
import {formatDate} from "../src/format.ts";

const fixture=new URL("./r2-view-harness.mjs",import.meta.url).href;
const hook=registerHooks({load(url,c,next) {
  const r=next(url,c);
  if(url!==fixture)return r;
  const source=Buffer.from(r.source).toString()
    .replace("function ensureDomHost()","export function ensureDomHost()")
    .replace('if (spec.endsWith("/Button.tsx")) return deps.button;',
      'if (spec.endsWith("/useOvptOverlayDialog.tsx")) return compiledFullView("components/ovpt-ui/useOvptOverlayDialog",null,deps); if (spec.endsWith("/Button.tsx")) return deps.button;');
  return {...r,source};
}});
const {renderComponent,ensureDomHost,textOf}=await import(fixture);
hook.deregister();
ensureDomHost();
globalThis.HTMLElement=document.body.constructor;
window.location=new URL("https://ai-guard.airgap.demo.ovpt.ai/overview");
HTMLElement.prototype.scrollIntoView=()=>{};
HTMLElement.prototype.getBoundingClientRect=()=>({top:0,bottom:0,width:0,height:0});
async function mount(t,name,props,folder="components"){
  const ui=await renderComponent(folder,name,props,"fr");
  t.after(()=>ui.close());
  return ui;
}

test("first visit tracks completion, pending work, dismiss and explicit actions",async t=>{
  const seen=[];
  const ui=await mount(t,"OnboardingGuide",{
    versionsMatched:false,canManageEgress:false,onOpenHealth:()=>seen.push("health"),
    onOpenEgressWizard:()=>seen.push("view"),onOpenSimulator:()=>seen.push("simulator"),
    onOpenSessions:()=>seen.push("sessions"),onOpenProviders:()=>seen.push("providers"),
    onStartTour:()=>seen.push("tour"),onDismiss:()=>seen.push("dismiss"),
  });
  const click=id=>ui.do(()=>ui.get(id).onClick());
  assert.equal(textOf(ui.get("onboarding-mobile-progress")),"0/3");
  await click("onboarding-mobile-toggle");
  assert.equal(ui.get("onboarding-mobile-toggle")["aria-expanded"],true);
  for(const id of ["onboarding-step-health","onboarding-step-egress","onboarding-step-simulate","onboarding-step-sessions","m321-onboarding-providers-btn","onboarding-start-tour","onboarding-dismiss"])await click(id);
  assert.deepEqual(seen,["health","view","simulator","sessions","providers","tour","dismiss"]);
  await ui.change({versionsMatched:true,hasEgressRules:false,canManageEgress:true});
  assert.equal(textOf(ui.get("onboarding-mobile-progress")),"1/3");
  await ui.change({hasEgressRules:true,hasOpenedWorkspaceOrSession:true});
  assert.equal(textOf(ui.get("onboarding-mobile-progress")),"3/3");
  assert.equal(ui.get("onboarding-mobile-toggle")["aria-expanded"],false);
  await click("onboarding-mobile-toggle");
  assert.equal(ui.get("onboarding-mobile-toggle")["aria-expanded"],true);
});

test("inbound banner stays in lane, propagates resolution and supports dismissal",async t=>{
  const ctx=resolveOvptSuiteContext({currentApp:"ai-guard",location:window.location});
  let closed=0;
  const ui=await mount(t,"SuiteReturnBanner",{inbound:null,resolution:null,onDismiss:()=>closed++});
  assert.equal(ui.get("m321-suite-return-banner"),undefined);
  for(const from of ["aifm","dam","scribe","hector","unleash"]){
    const inbound=parseSuiteInboundContext("?from="+from+"&ws=RD&return="+encodeURIComponent(ctx.byId[from]+"/office?lang=en"),ctx);
    await ui.change({inbound,resolution:null});
    const a=ui.get("m321-suite-return-cta");
    assert.equal(new URL(a.href).origin,ctx.byId[from]);
    assert.ok(ui.get("suite-return-banner-badge-detail-workspace"));
    await ui.change({resolution:{reason:"confirmed",ref:"item-2"}});
    const url=new URL(ui.get("m321-suite-return-cta").href);
    assert.deepEqual(Object.fromEntries(url.searchParams),{lang:"en",aiguard_resolved:"confirmed",aiguard_ref:"item-2"});
  }
  await ui.do(()=>ui.get("suite-return-banner-btn-button").onClick());
  assert.equal(closed,1);
});

for (const name of ["OvptModal","OvptDrawer"])test(name+" handles Escape and focus restoration across open/close",async t=>{
  const keydown=new Set();
  t.mock.method(document,"addEventListener",(k,fn)=>{if(k==="keydown")keydown.add(fn);});
  t.mock.method(document,"removeEventListener",(k,fn)=>{if(k==="keydown")keydown.delete(fn);});
  const trigger=document.createElement("button");
  trigger.focus();
  let actions=0;
  const ui=await mount(t,name,{open:false,testId:"overlay",title:"Détail",children:"Dossier",closeLabel:"Fermer",onClose:()=>actions++},"components/ovpt-ui");
  assert.equal(ui.get("overlay"),undefined);
  await ui.change({open:true});
  assert.equal(ui.get("overlay").role,"dialog");
  assert.equal(keydown.size,1);
  const key=k=>{for(const fn of keydown)fn({key:k,preventDefault(){}});};
  key("Enter");assert.equal(actions,0);
  key("Escape");assert.equal(actions,1);
  await ui.change({open:false});
  assert.equal(document.activeElement,trigger);
  assert.equal(keydown.size,0);
  await ui.change({open:true,side:"left",subtitle:"Note",description:"Note",footer:"Aide",closeOnEscape:false,closeOnBackdrop:false});
  key("Escape");assert.equal(actions,1);
  assert.ok(ui.get("overlay")["aria-describedby"]);
  assert.ok(ui.get("overlay-footer"));
  await ui.change({open:false});
});

test("empty state and timestamp formatter preserve operational details",async t=>{
  const ui=await mount(t,"EmptyState",{title:"Vide",description:"Démarrer un dossier",icon:"i"},"ui");
  assert.ok(ui.text.includes("Démarrer un dossier"));
  await ui.change({action:"Créer"});
  assert.ok(ui.text.includes("Créer"));
  for (const bad of [null,"invalid"])assert.equal(formatDate(bad),"Inconnu");
  assert.match(formatDate("2027-01-03T10:00:00Z",true),/2027/);
  assert.match(formatDate("2027-01-03T10:00:00Z"),/\d\d:\d\d/);
});
