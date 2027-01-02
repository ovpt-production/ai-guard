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
import {buildAiGuardTourSteps} from "../src/components/tour/ai-guard-tour-steps.ts";
import {getTourStorageKey,isTourCompleted,shouldAutoStartTour} from "../src/components/tour/tour-types.ts";
const {localization}=await import(harness);
const pop="ovpt-tour-popover",advance="ovpt-tour-next",previous="ovpt-tour-prev",hint="ovpt-tour-hint",spot="ovpt-tour-spotlight";
const nodes=el=>[el,...el.childNodes.flatMap(nodes)];
const host=id=>nodes(document.body).find(x=>x.getAttribute("data-testid")===id);
const attr=(id,key)=>host(id).style[key];
const selectable=()=>buildAiGuardTourSteps({hasPersonalSessionsAccess:true});
const fakeStyle=()=>({setProperty(k,v){this[k]=v;},removeProperty(k){delete this[k];}});
async function tour(t,{width=1280,height=800,stepList=selectable(),role="personal",lang="fr",route="/workspaces",reduced=false}={}){
 t.mock.timers.enable({apis:["setTimeout"]});
 const commands=[],wins=new Map(),docs=new Map(),store=new Map(),watchers=[],scrolls=[];
 const listeners=(o,acc)=>{
  t.mock.method(o,"addEventListener",(name,fn)=>{if(!acc.has(name))acc.set(name,new Set());acc.get(name).add(fn);});
  t.mock.method(o,"removeEventListener",(name,fn)=>acc.get(name)?.delete(fn));
 };
 listeners(window,wins);listeners(document,docs);
 window.localStorage={getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)};
 window.innerWidth=width;window.innerHeight=height;window.matchMedia=()=>({matches:reduced});
 const create=document.createElement.bind(document);
 t.mock.method(document,"createElement",tag=>{const el=create(tag);el.style=fakeStyle();
  el.getBoundingClientRect=()=>({width:Math.min(360,window.innerWidth-24),height:220,left:0,top:0});
  el.contains=node=>nodes(el).includes(node);return el;});
 const elements=new Map();
 for(const step of stepList)for(const selector of [step.target,step.mobileFallbackTarget].filter(Boolean)){
  const el=document.createElement("button");el.closest=q=>q===selector?el:null;
  el.scrollIntoView=x=>scrolls.push([selector,x.behavior]);
  el.box={width:90,height:34,top:70,left:160};
  el.getBoundingClientRect=()=>window.innerWidth<1024&&selector.includes('="nav-')?{width:0,height:0}:el.box;
  elements.set(selector,el);
 }
 document.querySelector=selector=>elements.get(selector)??null;
 globalThis.ResizeObserver=class {constructor(fn){this.fn=fn;this.stopped=false;watchers.push(this);}observe(){}disconnect(){this.stopped=true;}};
 t.after(()=>{delete globalThis.ResizeObserver;});
 const labels=localization(lang);
 const ui=await renderComponent("components/tour","OvptGuidedTour",{productKey:"ai-guard",activeRole:role,steps:stepList,isOpen:true,
  currentRoute:route,t:labels.t,onClose:()=>commands.push("close"),onComplete:()=>commands.push("complete")},lang);
 const fire=(map,key,arg)=>{for(const fn of [...(map.get(key)??[])])fn(arg);};
 const press=async(key,tagName="BUTTON")=>{let prevented=false;
  await ui.do(()=>fire(wins,"keydown",{key,target:{tagName},preventDefault(){prevented=true;}}));return prevented;};
 const timer=ms=>ui.do(()=>t.mock.timers.tick(ms));
 const hit=selector=>ui.do(()=>fire(docs,"click",{target:elements.get(selector)}));
 const resize=()=>ui.do(()=>fire(wins,"resize",{}));
 const controls=actions(t,ui);const step=()=>controls.get(pop)["data-step-id"];
 return {...controls,step,elements,timer,hit,resize,press,store,wins,docs,commands,scrolls,watchers};
}
test("D • trois étapes personnelles, clic sur la cible, retour clavier, saisie préservée et achèvement propre au rôle",async t=>{
 const {ui,get,step,hit,timer,press,commands,click,store}=await tour(t);
 assert.equal(step(),"personal-unleash-atelier");assert.equal(await press("ArrowRight","INPUT"),false);
 assert.equal(await press("ArrowRight","TEXTAREA"),false);assert.equal(await press("ArrowRight","SELECT"),false);
 assert.equal(await press("ArrowLeft"),false);assert.equal(step(),"personal-unleash-atelier");
 await hit('[data-tour="personal-atelier-card"]');assert.match(get(hint).className,/is-done/);
 await timer(219);assert.equal(step(),"personal-unleash-atelier");await timer(1);assert.equal(step(),"personal-sessions-tab");
 assert.equal(await press("ArrowLeft"),true);assert.equal(step(),"personal-unleash-atelier");assert.equal(await press("ArrowRight"),true);
 await click(advance);assert.equal(step(),"shared-suite-ovpt");await click(advance);
 assert.deepEqual(commands,["complete","close"]);assert.equal(store.get(getTourStorageKey("ai-guard","personal")),"true");
 assert.equal(isTourCompleted("ai-guard","admin"),false);
});
test("D • accueil sans sessions, passer la visite, rouvrir dans le rôle administrateur, fermer et reprendre par Échap",async t=>{
 const {ui,get,step,click,press,commands}=await tour(t,{stepList:buildAiGuardTourSteps(),lang:"en"});
 assert.match(textOf(get("ovpt-tour-step-badge")),/1.*2/);await click(advance);assert.equal(step(),"shared-suite-ovpt");
 await click("ovpt-tour-skip");assert.deepEqual(commands,["close"]);
 await ui.change({isOpen:false});assert.ok(!ui.get(pop));await ui.change({isOpen:true,activeRole:"admin"});
 assert.equal(step(),"admin-overview-posture");assert.match(textOf(get("ovpt-tour-step-badge")),/1.*7/);
 await click("ovpt-tour-close");assert.equal(isTourCompleted("ai-guard","admin"),true);
 await ui.change({isOpen:false});await ui.change({isOpen:true});assert.equal(await press("Escape"),true);
 assert.deepEqual(commands,["close","close","close"]);
});
test("D • navigation administrative réactive, repli sur le menu mobile à 390 et retour bureau à 1 440",async t=>{
 const {ui,get,step,hit,timer,scrolls,resize,watchers}=await tour(t,{width:390,height:844,role:"admin",route:"/users",reduced:true});
 await ui.change({currentRoute:"/overview"});await timer(220);assert.equal(step(),"admin-simulator");
 await hit('[data-tour="open-action-simulator"]');await timer(220);assert.equal(step(),"admin-egress-rules");
 assert.deepEqual(scrolls.at(-1),['[data-tour="mobile-menu-open"]',"auto"]);
 await resize();assert.equal(attr(pop,"--ovpt-tour-pop-left"),"18px");assert.equal(attr(spot,"--ovpt-tour-spot-left"),"154px");
 window.innerWidth=1440;
 for(const [route,wanted]of [["/egress","admin-approvals-queue"],["/approvals","admin-journal-audit"],["/audit","admin-workspaces-unleash"],["/workspaces","shared-suite-ovpt"]]){
  await ui.change({currentRoute:route});await timer(220);assert.equal(step(),wanted);
 }
 assert.equal(watchers.filter(w=>!w.stopped).length,1);await ui.change({isOpen:false});assert.equal(watchers.filter(w=>!w.stopped).length,0);
});
test("D • adaptation géométrique des cibles près des bords et retour au centre quand la cible disparaît",async t=>{
 const steps=["bottom","top","right","left","center"].map((placement,i)=>({...selectable().at(-1),id:"step-"+i,placement,target:"#step-"+i}));
 const {ui,get,click,elements,resize}=await tour(t,{stepList:steps,width:1280,height:800});
 for(const [i,y,x,expected] of [[0,730,40,"top"],[1,10,40,"bottom"],[2,200,1190,"left"],[3,200,5,"right"],[4,500,700,"center"]]){
  const el=elements.get("#step-"+i);el.box={width:40,height:30,left:x,top:y};
  if(i)await click(advance);await resize();
  assert.match(get(pop).className,new RegExp("placement-"+expected));
  assert.ok(parseFloat(attr(pop,"--ovpt-tour-pop-left"))>=12);
 }
 elements.delete("#step-4");await resize();assert.ok(!ui.get(spot));assert.equal(attr(pop,"--ovpt-tour-pop-top"),undefined);
});
test("M338-AIG-D030 • un double clic sur la même carte ne doit pas sauter l’étape personnelle suivante",async t=>{
 const {step,hit,timer}=await tour(t);
 const selector='[data-tour="personal-atelier-card"]';await hit(selector);await hit(selector);
 await timer(220);assert.equal(step(),"personal-sessions-tab");
});
test("D • un panneau qui arrive en retard ne déclenche la suite qu’après observation et un repli annule le délai",async t=>{
 let callback,active=false;
 globalThis.MutationObserver=class{constructor(fn){callback=fn;}observe(){active=true;}disconnect(){active=false;}};
 t.after(()=>delete globalThis.MutationObserver);
 const first={...selectable()[6],reactiveTrigger:{type:"selector",selector:"#ready"}};
 const steps=[first,selectable().at(-1)];
 const {ui,get,step,elements,timer,commands}=await tour(t,{stepList:steps});
 assert.equal(active,true);elements.set("#ready",document.createElement("section"));await ui.do(()=>callback());
 assert.equal(active,false);assert.match(get(hint).className,/is-done/);
 await ui.change({isOpen:false});await timer(250);assert.deepEqual(commands,[]);
 await ui.change({isOpen:true});await timer(220);assert.equal(step(),"shared-suite-ovpt");
});
test("D • une cible absente utilise la position centrale et la visite peut reprendre après fermeture",async t=>{
 const first={...selectable()[6],target:undefined,reactiveTrigger:{type:"manual"}};
 const {ui,get,click,step}=await tour(t,{stepList:[first,selectable().at(-1)]});
 assert.ok(!ui.get(spot));assert.match(get(pop).className,/placement-center/);
 await click(advance);get(spot);await click(previous);assert.ok(!ui.get(spot));
 await ui.change({isOpen:false});assert.ok(!ui.get(pop));await ui.change({isOpen:true});assert.equal(step(),first.id);
});
