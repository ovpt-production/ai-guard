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
    .replace("const tree = module[name](p);","const tree = module[p.exportedComponent ?? name](p);")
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
const elements=root=>[root,...root.childNodes.flatMap(elements)];
const control=(ui,id)=>elements(ui.host).find(x=>x.getAttribute("data-testid")===id);
HTMLElement.prototype.querySelector=function(q){return elements(this).find(n=>q.includes("data-dialog-focus")&&n.hasAttribute("data-dialog-focus")&&!n.hasAttribute("disabled"));};
HTMLElement.prototype.contains=function(el){return elements(this).includes(el);};
HTMLElement.prototype.addEventListener=function(n,fn){
 this.events??=new Map();if(!this.events.has(n))this.events.set(n,new Set());this.events.get(n).add(fn);
};
HTMLElement.prototype.removeEventListener=function(n,fn){this.events?.get(n)?.delete(fn);};
HTMLElement.prototype.emit=function(name,evt={}){for(const fn of this.events?.get(name)??[])fn(evt);};
HTMLElement.prototype.showModal=function(){this.open=true;};
HTMLElement.prototype.close=function(){this.open=false;this.emit("close");};
HTMLElement.prototype.matches=function(){return this.shown;};
HTMLElement.prototype.showPopover=function(){this.shown=true;};HTMLElement.prototype.hidePopover=function(){this.shown=false;};
const button="choice",field="choice-search";
async function combo(t,override={}){
 const changes=[];
 const options=[{label:"Nord",value:"north",keywords:"foyer"},{label:"Sud",value:"south",hint:"Zone sud"},{label:"Centre",value:"center"}];
 const ui=await renderComponent("ui","Combobox",{dataTestId:button,value:"",options,placeholder:"Choix",ariaLabel:"Espace",
  onChange:(value,opt)=>changes.push([value,opt?.label]),...override},"fr");
 const a=actions(t,ui);
 const key=async(name,id=field,composing=false)=>{
  const stopped=[];
  await ui.do(()=>a.get(id).onKeyDown({key:name,nativeEvent:{isComposing:composing},preventDefault:()=>stopped.push("prevent"),stopPropagation:()=>stopped.push("stop")}));
  return stopped;
 };
 return {...a,changes,options,key};
}
test("D • commande filtrable, effacer la recherche, valeur libre choisie au clic puis reprise au clavier après réordonnancement",async t=>{
 const {ui,get,click,change,changes,options,key}=await combo(t,{allowCustom:true});
 await click(button);assert.equal(get(button)["aria-expanded"],true);
 await change(field,"foyer");assert.ok(!ui.get("choice-option-south"));get("choice-option-north");
 await click("choice-clear");assert.equal(get(field).value,"");assert.equal(document.activeElement===control(ui,field),true);
 await change(field,"  Hors liste  ");await click("choice-custom");
 assert.deepEqual(changes,[["Hors liste",undefined]]);assert.equal(document.activeElement===control(ui,button),true);
 await click(button);await key("ArrowDown");await ui.change({options:[options[1],options[2],options[0]]});
 assert.equal(get(field)["aria-activedescendant"],get("choice-option-south").id);
 await key("Enter");assert.deepEqual(changes.at(-1),["south","Sud"]);
 await click(button);await click("choice-option-center");assert.deepEqual(changes.at(-1),["center","Centre"]);
});
test("D • navigation circulaire, composition de texte, Échap, perte de focus et désactivation du champ ouvert",async t=>{
 const {ui,get,click,change,key,changes}=await combo(t);
 await click(button);assert.deepEqual(await key("Enter",field,true),[]);assert.deepEqual(changes,[]);
 await key("ArrowUp");assert.equal(get(field)["aria-activedescendant"],get("choice-option-center").id);
 await key("ArrowDown");assert.equal(get(field)["aria-activedescendant"],get("choice-option-north").id);
 await key("End");assert.equal(get(field)["aria-activedescendant"],get("choice-option-center").id);
 await key("Home");await change(field,"absent");assert.equal(get(field)["aria-activedescendant"],undefined);
 await key("Enter");assert.deepEqual(changes,[]);
 assert.deepEqual(await key("Escape","choice-panel",true),[]);assert.deepEqual(await key("Escape","choice-panel"),["prevent","stop"]);
 assert.equal(get(button)["aria-expanded"],false);
 await click(button);const group=()=>ui.nodes.find(x=>x.onBlur);
 await ui.do(()=>group().onBlur({currentTarget:ui.host,relatedTarget:control(ui,field)}));get(field);
 await ui.do(()=>group().onBlur({currentTarget:ui.host,relatedTarget:null}));assert.ok(!ui.get(field));
 await click(button);await ui.change({disabled:true});assert.ok(!ui.get(field));assert.equal(get(button).disabled,true);
});
test("D • dialogue, focus sur Annuler, annulation et confirmation, verrouillage pendant le traitement",async t=>{
 const actionsTaken=[];
 const ui=await renderComponent("ui","Dialog",{exportedComponent:"ConfirmDialog",open:true,dataTestId:"review",
 title:"Relire",body:"Valider le document",confirmLabel:"Confirmer",onClose:()=>actionsTaken.push("close"),onConfirm:()=>actionsTaken.push("confirm")},"fr");
 const {click,get}=actions(t,ui);
 assert.equal(document.activeElement===control(ui,"review-cancel"),true);await click("review-cancel");
 await click("review-confirm");assert.deepEqual(actionsTaken,["close","confirm"]);
 await ui.change({loading:true});assert.equal(get("review-confirm").disabled,true);assert.equal(get("review-cancel").disabled,true);
 get("review-busy-status");const popup=control(ui,"review");let prevented=false;
 await ui.do(()=>popup.emit("cancel",{preventDefault(){prevented=true;}}));assert.equal(prevented,true);
 await ui.do(()=>popup.close());assert.equal(popup.open,true);assert.deepEqual(actionsTaken,["close","confirm"]);
 await ui.change({loading:false});await ui.change({open:false});assert.equal(popup.open,false);assert.deepEqual(actionsTaken,["close","confirm"]);
});
test("D • fermer un panneau par le fond, distinguer un geste démarré dans le contenu et demander confirmation si le brouillon est modifié",async t=>{
 const events=[];
 const ui=await renderComponent("ui","Dialog",{exportedComponent:"NativeDialog",open:true,dataTestId:"sheet",variant:"drawer-left",
  title:"Panneau",children:"En cours",onClose:()=>events.push("close")},"en");
 const {get,click}=actions(t,ui);const el=control(ui,"sheet");
 const press=(a,b)=>ui.do(()=>{el.emit("pointerdown",{target:a});el.emit("pointerup",{target:b});});
 await press(el,el.firstChild);await press(el.firstChild,el);assert.deepEqual(events,[]);
 await press(el,el);assert.deepEqual(events,["close"]);assert.equal(el.open,false);
 await ui.change({open:false});await ui.change({open:true,guardClose:true});assert.equal(el.open,true);
 await click("sheet-close");await press(el,el);assert.equal(events.length,3);assert.equal(el.open,true);
 let prevented=false;
 await ui.do(()=>el.emit("cancel",{preventDefault(){prevented=true;}}));assert.equal(prevented,true);assert.equal(events.length,4);
 await ui.do(()=>el.close());assert.equal(el.open,true);assert.equal(events.length,5);
});
test("D • ouvrir et replier les détails, écarter les valeurs sans contenu et retrouver la preuve dans le tiroir dédié",async t=>{
 const entries=[{label:"Référence",value:"Rapport A"},{label:"Vide",value:" "}];
 const ui=await renderComponent("ui","TechDetailsDrawer",{exportedComponent:"TechDetailsInline","data-testid":"info",label:"Détails",entries},"fr");
 const {click,get}=actions(t,ui);assert.equal(get("info")["aria-expanded"],false);assert.doesNotMatch(ui.text,/Rapport A/);
 await click("info");assert.equal(get("info")["aria-expanded"],true);
 assert.match(ui.text,/Rapport A/);assert.doesNotMatch(ui.text,/Vide/);await click("info");assert.doesNotMatch(ui.text,/Rapport A/);
 await ui.change({entries:[]});assert.ok(!ui.get("info"));
 const pane=await renderComponent("ui","TechDetailsDrawer",{exportedComponent:"TechDetailsButton","data-testid":"summary",
  title:"Rapport",entries,detached:true,rawJson:{version:1}},"fr");
 const one=actions(t,pane);assert.match(one.get("summary")["aria-label"],/Rapport/);await one.click("summary");
 assert.equal(one.get("summary-dialog").open,true);assert.match(document.body.textContent,/Rapport A/);
 await pane.do(()=>one.get("summary-dialog").onClose());assert.equal(one.get("summary-dialog").open,false);
});
test("D • la copie simulée ne valide pas une ancienne valeur après changement de ligne et signale l’échec du presse-papiers",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});const outcomes=[],writes=[],hold=deferred();
 const old=Object.getOwnPropertyDescriptor(navigator,"clipboard");
 Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>{writes.push(text);if(writes.length===1)return hold.promise;
  if(writes.length===2)throw new Error("unavailable");}},configurable:true});
 t.after(()=>{if(old)Object.defineProperty(navigator,"clipboard",old);else delete navigator.clipboard;});
 t.mock.method(noopToast,"error",()=>outcomes.push("failed"));t.mock.method(noopToast,"success",()=>outcomes.push("ok"));
 const ui=await renderComponent("ui","TechDetailsDrawer",{exportedComponent:"CopyIdButton","data-testid":"copy",value:"A",label:"Copier"},"fr");
 const {click,get}=actions(t,ui);
 await click("copy");await ui.change({value:"B"});await ui.do(()=>hold.resolve());assert.deepEqual(outcomes,[]);
 await click("copy");await click("copy");assert.deepEqual(outcomes,["failed","ok"]);assert.deepEqual(writes,["A","B","B"]);
 await ui.do(()=>t.mock.timers.tick(1800));assert.equal(get("copy")["aria-label"],"Copier");
});
test("M338-AIG-D032 • le libellé de deux choix homonymes doit rester discernable si leurs références partagent début et fin",async t=>{
 const choices=["atelier-equipe-nord-2027","atelier-equipe-sud-2027"].map(value=>({value,label:"Atelier"}));
 const {get,click}=await combo(t,{options:choices});
 await click(button);const labels=choices.map(x=>textOf(get("choice-option-"+x.value)));
 assert.notEqual(labels[0],labels[1]);
});
