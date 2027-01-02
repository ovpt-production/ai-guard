import {test} from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {context,principal,catalogue,organization,tenantScope,uuid,secondUuid} from "./human-fixtures.mjs";

// Use the repository React DOM host. Expose toast observations, and adapt
// unloaded child controls without replacing the state machine under test.
const harness=new URL("./r2-view-harness.mjs",import.meta.url).href;
const override=registerHooks({load(url,c,next){
  const r=next(url,c);
  if(url!==harness)return r;
  const source=Buffer.from(r.source).toString()
    .replace('if (spec.endsWith(".tsx")) return widget;', 'if (spec.endsWith("useOvptOverlayDialog.tsx")) return compiledFullView("components/ovpt-ui/useOvptOverlayDialog",hook,deps); if (spec.endsWith(".tsx")) return widget;')
    .replace("const tree = module[name](p);",`const component = module[p.exportedComponent ?? name];
      const Probe = () => {p.report(module.useToast());return null;};
      const tree = p.report ? component({children:React.createElement(Probe)}) :
        component.render ? component.render(p,null) : component(p);`)
    .replace("function ensureDomHost()","export function ensureDomHost()")
    .replace("const noopToast = {","export const noopToast = {info(){},")
    .replace("DropdownMenu: widget, Tabs: widget,","RadixSelect: wrapped('RadixSelect'), DropdownMenu: widget, Tabs: widget,")
    .replace("default: React, memo: (fn) => fn","default: React, lazy:()=>wrapped('LazyChild'), memo: (fn) => fn")
    .replace("get nodes() { return nodes; }","host, get nodes() { return nodes; }");
  return {...r,source};
}});
const {renderView,renderComponent,textOf,ensureDomHost,noopToast}=await import(harness);
override.deregister();
ensureDomHost();
globalThis.HTMLElement=document.body.constructor;
HTMLElement.prototype.scrollIntoView=()=>{};
window.location=new URL("https://example.invalid/");
const visit=(state,title,path)=>{window.location=new URL(path,window.location);};
window.history={pushState:visit,replaceState:visit};
function actions(t,ui){
  t.after(()=>ui.close());
  function get(id){const x=ui.get(id);assert.ok(x,"Expected control "+id);return x;}
  const click=id=>ui.do(()=>{const n=get(id);assert.notEqual(n.disabled,true,id);n.onClick();});
  const change=(id,value)=>ui.do(()=>get(id).onChange({target:{value,checked:!!value}}));
  const select=(id,value)=>ui.do(()=>get(id).onValueChange(value));
  return {ui,get,click,change,select};
}
const admin=()=>({...context("a".repeat(64),"administration"),
 capabilities:["read_metadata","read_tenant_metadata","manage_memberships","stop_session"],
 operations:catalogue({resources_read:organization,events_read_metadata:organization,
 workers_read:tenantScope,brokers_read:tenantScope,summary_read:tenantScope,quota_read:tenantScope,
 usage_read:tenantScope,memberships_read:organization,memberships_manage:["granted","organization","available"]})});
const marker=i=>"00000000-0000-4000-8000-"+String(i).padStart(12,"0");
const deferred=()=>Promise.withResolvers();
const tree=el=>[el,...el.childNodes.flatMap(tree)];
const byId=(ui,id)=>tree(ui.host).find(n=>n.getAttribute("data-testid")===id);
HTMLElement.prototype.contains=function(el){return tree(this).includes(el);};
HTMLElement.prototype.matches=function(){return this.shown;};
HTMLElement.prototype.showPopover=function(){this.shown=true;};HTMLElement.prototype.hidePopover=function(){this.shown=false;};
const render=async(t,file,props,lang="fr",folder="ui")=>actions(t,await renderComponent(folder,file,props,lang));
for(const [kind,id,closeOnBackdrop]of [["OvptModal","modal",true],["OvptDrawer","drawer",false]]){
 test("D • "+kind+" : ouverture, focus, fermeture, Échap et retour à la commande initiale",async t=>{
  const events=[],listeners=new Set();
  t.mock.method(document,"addEventListener",(event,fn)=>{if(event==="keydown")listeners.add(fn);});
  t.mock.method(document,"removeEventListener",(event,fn)=>{if(event==="keydown")listeners.delete(fn);});
  const old=document.createElement("button");old.focus();
  const {ui,get,click}=await render(t,kind,{testId:id,open:true,title:"Document",description:"Dossier",subtitle:"Dossier",
   closeLabel:"Fermer",closeOnBackdrop,footer:"ok",children:"Rapport",onClose:()=>events.push("close")},"fr","components/ovpt-ui");
  assert.equal(get(id).role,"dialog");assert.equal(document.activeElement===byId(ui,id+"-close"),true);
  assert.equal(get(id)["aria-labelledby"],get(id+"-title").id);
  await click(id+"-backdrop");assert.equal(events.length,closeOnBackdrop?1:0);
  await click(id+"-close");assert.equal(events.length,closeOnBackdrop?2:1);
  let prevented=0;const key=()=>ui.do(()=>{for(const fn of listeners)fn({key:"Escape",preventDefault(){prevented++;}});});
  await key();assert.equal(prevented,1);
  await ui.change({closeOnEscape:false});await key();assert.equal(prevented,1);
  await ui.change({open:false});assert.equal(document.activeElement===old,true);assert.equal(listeners.size,0);assert.ok(!ui.get(id));
 });
}
test("D • commandes simples et cartes indicatrices, empêcher le double geste en cours mais rendre le contrôle disponible à la fin",async t=>{
 const effects=[];
 const {ui,get,click}=await render(t,"Button",{"data-testid":"submit",children:"Appliquer",loading:true,onClick:()=>effects.push("click")});
 assert.equal(get("submit")["aria-busy"],true);
 await ui.do(()=>get("submit").onClick({preventDefault:()=>effects.push("prevent"),stopPropagation:()=>effects.push("stop")}));
 await ui.change({loading:false});await click("submit");assert.deepEqual(effects,["prevent","stop","click"]);
 const card=await render(t,"Card",{exportedComponent:"KpiCard","data-testid":"metric",label:"Demandes",value:"12",sublabel:"en attente",tone:"amber"});
 assert.equal(card.get("metric").tag,"div");assert.equal(card.get("metric").onClick,undefined);
 await card.ui.change({onClick:()=>effects.push("metric"),tone:"accent"});
 assert.equal(card.get("metric").tag,"button");await card.click("metric");assert.equal(effects.at(-1),"metric");
});
test("D • date relative et exacte, changement de langue et fermeture du détail sans déclencher le parent",async t=>{
 const iso="2027-01-01T10:00:00Z",id="relative-time-disclosure";
 const {ui,get}=await render(t,"RelativeTime",{iso});const exact=get(id).title;
 assert.notEqual(textOf(get(id)),exact);let stops=0;
 const toggle=open=>ui.do(()=>{get(id).onClick({stopPropagation(){stops++;}});ui.nodes.find(x=>x.onToggle).onToggle({currentTarget:{open}});});
 await toggle(true);assert.equal(textOf(get(id)),exact);await ui.locale("en");
 assert.notEqual(get(id).title,exact);assert.equal(textOf(get(id)),get(id).title);
 await toggle(false);assert.notEqual(textOf(get(id)),get(id).title);assert.equal(stops,2);
 await ui.change({iso:null});assert.ok(!ui.get(id));
});
test("D • le volet d’inspection conserve l’identité de sa ligne et les deux dates du parcours puis transmet la fermeture",async t=>{
 const closes=[];const date="2027-01-01T10:00:00Z";
 const {ui,get}=await render(t,"InspectionDrawer",{open:true,onClose:()=>closes.push(true),dataTestId:"item",title:"Dossier",subtitle:"Ligne",
 summary:{who:"Office",what:"Contrat",decisionLabel:"En attente",decisionTone:"amber",reason:"Relecture",timestampIso:date,primaryRefId:uuid},
 timeline:[{label:"Demande",at:date,detail:"Rapport"},{label:"Lecture",at:"2027-01-01T11:00:00Z"}],techEntries:[{label:"Référence",value:uuid}]});
 assert.equal(get("item").open,true);assert.equal(get("item-copy-id-btn").value,uuid);
 assert.equal(textOf(get("item-decision-badge")),"En attente");
 assert.deepEqual(ui.nodes.filter(n=>!!n.iso).map(x=>x.iso),[date,date,"2027-01-01T11:00:00Z"]);
 await ui.do(()=>get("item").onClose());assert.deepEqual(closes,[true]);
});
test("D • une notification sous le pointeur reste lisible et le focus revient à la commande de départ après fermeture",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});let api;
 const {ui,get,click}=await render(t,"Toast",{exportedComponent:"ToastProvider",report:value=>{api=value;}});
 const origin=document.createElement("button");origin.isConnected=true;origin.focus();
 const tick=n=>ui.do(()=>t.mock.timers.tick(n));
 await ui.do(()=>api.success("Rapport créé","Résultat prêt"));const node=get("toast-item-success-1");
 await tick(20);assert.match(textOf(get("toast-live-status")),/Rapport créé. Résultat prêt/);
 await ui.do(()=>{node.onMouseEnter();node.onFocus({relatedTarget:origin});node.onBlur();});
 await tick(14000);get("toast-item-success-1");
 await ui.do(()=>{node.onFocus({relatedTarget:origin});node.onMouseLeave();});await tick(4000);get("toast-item-success-1");
 await ui.do(()=>api.error("Interruption"));await click("toast-dismiss-1");assert.ok(!ui.get("toast-item-success-1"));
 assert.equal(document.activeElement===byId(ui,"toast-dismiss-2"),true);
 await click("toast-dismiss-2");assert.equal(document.activeElement===origin,true);
});
test("D • l’annonce vocale réussie ne double pas la zone de repli, une interruption active le repli et le nettoyage annule ses temporisateurs",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});let api;const calls=[];
 document.ariaNotify=msg=>{calls.push(msg);if(calls.length>1)throw new Error("interrompu");};t.after(()=>delete document.ariaNotify);
 const {ui,get}=await render(t,"Toast",{exportedComponent:"ToastProvider",report:x=>{api=x;}});
 const tick=ms=>ui.do(()=>t.mock.timers.tick(ms));
 await ui.do(()=>api.info("Lecture terminée"));await tick(20);assert.equal(textOf(get("toast-live-status")),"");
 await ui.do(()=>api.error("Interrompu"));await tick(20);assert.equal(textOf(get("toast-live-status")),"Interrompu");
 await ui.do(()=>{api.push({title:"Délai",tone:"warning"});api.clear();});
 await tick(13000);assert.equal(textOf(get("toast-live-status")),"");assert.ok(!ui.get("toast-item-warning-3"));
 assert.deepEqual(calls,["Lecture terminée","Interrompu","Délai"]);
});
test("D • ouvrir puis fermer la version du tableau de bord sans relancer ses lectures",async t=>{
 const version={version:"26.12.29",build:{id:"local",revision:"a".repeat(40)}};
 globalThis.__AI_GUARD_FRONTEND_IDENTITY__=version;
 const reads=[];t.mock.method(globalThis,"fetch",async path=>{
  reads.push(path);return Response.json({...version,schema_version:1,product:"ai-guard",
   component:path.includes("gateway")?"gateway":"dashboard",deployment_mode:"local_compose"});});
 const {ui,get,click}=await render(t,"BuildIdentityPill",{},"fr","components");await ui.do();
 await click("build-identity-pill");assert.equal(get("build-identity-title-dialog").open,true);
 await ui.do(()=>get("build-identity-title-dialog").onClose());assert.equal(get("build-identity-title-dialog").open,false);assert.equal(reads.length,2);
});
