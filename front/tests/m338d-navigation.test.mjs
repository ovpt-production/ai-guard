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
    .replace('if (spec.endsWith(".tsx")) return widget;', 'if (spec==="@radix-ui/react-dropdown-menu") return new Proxy({}, {get:(_,key)=>["Root","Trigger"].includes(key)?require(spec)[key]:widget[key]}); if (spec.endsWith(".tsx")) return widget;')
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
// Trigger, state updates and keyboard events are real. Floating content uses
// the local React host adapter, without any native layout or browser.
const elements=root=>[root,...root.childNodes.flatMap(elements)];
const byId=(ui,id)=>elements(ui.host).find(x=>x.getAttribute("data-testid")===id);
const props=node=>node[Object.keys(node).find(k=>k.startsWith("__reactProps"))];
HTMLElement.prototype.contains=function(node){return elements(this).includes(node);};
Object.defineProperty(HTMLElement.prototype,"children",{get(){return this.childNodes;}});
Object.defineProperty(HTMLElement.prototype,"isConnected",{get(){return this.parentNode!==null;}});
HTMLElement.prototype.closest=()=>null;
globalThis.HTMLFormElement=class HTMLFormElement {};
const trigger=async (ui,id)=>{
 const el=byId(ui,id);assert.ok(el);assert.equal(el.getAttribute("aria-expanded"),"false");
 await ui.do(()=>props(el).onPointerDown({button:0,ctrlKey:false,preventDefault(){}}));
 assert.equal(el.getAttribute("aria-expanded"),"true");return el;
};
test("D • sélecteur de langue visible sur mobile, bascule puis retour au libellé et à la sélection initiaux",async t=>{
 const choices=[];
 const ui=await renderComponent("components","LanguageSelector",{"data-testid":"language",variant:"mobile",onLocaleSelect:x=>choices.push(x)},"fr");
 const {get}=actions(t,ui);const start=get("language")["aria-label"];
 const el=await trigger(ui,"language");await ui.do(()=>get("language-option-en").onSelect());
 assert.equal(get("language")["data-active-locale"],"en");assert.notEqual(get("language")["aria-label"],start);
 assert.equal(get("language-option-en")["aria-current"],"true");
 await ui.do(()=>get("language-option-fr").onSelect());assert.equal(get("language")["aria-label"],start);
 assert.deepEqual(choices,["en","fr"]);await ui.do(()=>props(el).onKeyDown({key:"Enter",preventDefault(){}}));assert.equal(el.getAttribute("aria-expanded"),"false");
});
test("D • options en dialogue, libellé initial et sélection dynamique déportée dans la même fenêtre",async t=>{
 const changes=[],top=document.createElement("dialog");t.mock.method(HTMLElement.prototype,"closest",key=>key==="dialog"?top:null);
 const ui=await renderComponent("ui","RadixPrimitives",{exportedComponent:"RadixSelect",dataTestId:"pick",value:"none",
  onValueChange:x=>changes.push(x),ariaLabel:"Équipe",placeholder:"Choisir",options:[{value:"A",label:"Nord"},{value:"B",label:"Sud",hint:"Paris"}]},"fr");
 const {get}=actions(t,ui);assert.equal(textOf(get("pick")),"Choisir");assert.ok(ui.nodes.some(x=>x.container===top));
 await trigger(ui,"pick");assert.match(textOf(get("pick-option-B")),/Sud.*Paris/);
 const group=ui.nodes.find(x=>x.onValueChange);
 await ui.do(()=>group.onValueChange("B"));assert.deepEqual(changes,["B"]);
 await ui.change({value:changes[0]});assert.equal(textOf(get("pick")),"Sud");
 await ui.change({ariaLabel:"Équipe Sud"});assert.equal(get("pick")["aria-describedby"],undefined);
});
test("D • le commutateur remonte la valeur demandée puis reflète le nouvel état contrôlé",async t=>{
 const changes=[];
 const ui=await renderComponent("ui","RadixPrimitives",{exportedComponent:"ToggleSwitch","data-testid":"option","aria-label":"Visible",checked:false,
  onCheckedChange:x=>changes.push(x)},"fr");actions(t,ui);
 const el=byId(ui,"option");assert.equal(el.getAttribute("aria-checked"),"false");
 await ui.do(()=>props(el).onClick({target:el,currentTarget:el,defaultPrevented:false,stopPropagation(){},isPropagationStopped(){return false;}}));
 assert.deepEqual(changes,[true]);await ui.change({checked:changes[0]});assert.equal(el.getAttribute("aria-checked"),"true");
});
test("D • palette ordonnée à nouveau en cours de navigation clavier, déplacement du focus et absence de validation pendant la composition",async t=>{
 const clicks=[],list=Array.from({length:8},(_,n)=>({id:"item"+n,label:"Équipe "+n,group:"Atelier",onSelect:()=>clicks.push(n)}));
 const ui=await renderComponent("components","CommandPaletteModal",{open:true,actions:list,onClose:()=>clicks.push("close")},"fr");
 const {get,change}=actions(t,ui);const field="palette-search-input",name=n=>"palette-action-item"+n;
 const key=(id,key,isComposing=false)=>ui.do(()=>get(id).onKeyDown({key,nativeEvent:{isComposing},preventDefault(){}}));
 const focus=async n=>{const el=byId(ui,name(n));el.focus();await ui.do(()=>get(name(n)).onFocus({currentTarget:el}));};
 await focus(3);assert.equal(get(name(3))["aria-selected"],true);
 await ui.do(()=>get(name(6)).onMouseMove());assert.equal(get(name(3))["aria-selected"],true);
 await key(name(3),"ArrowDown");assert.equal(document.activeElement===byId(ui,name(4)),true);
 await focus(4);await ui.change({actions:[list[4],list[0],list[1]]});
 assert.equal(get(field)["aria-activedescendant"],get(name(4)).id);
 await key(name(4)," ",true);assert.deepEqual(clicks,[]);await key(name(4)," ");assert.deepEqual(clicks,["close",4]);
 await ui.do(()=>get(name(4)).onBlur({relatedTarget:byId(ui,field)}));
 await change(field,"e\u0301quipe 1");assert.equal(get(field)["aria-activedescendant"],get(name(1)).id);
});
test("D • repère de défilement dans la palette, état vide puis sélection à la souris après restitution du champ",async t=>{
 const effects=[],list=Array.from({length:9},(_,i)=>({id:String(i),label:"Dossier "+i,group:"Atelier",onSelect:()=>effects.push(i)}));
 const ui=await renderComponent("components","CommandPaletteModal",{open:true,actions:list,onClose:()=>effects.push("close")},"en");
 const {get,change,click}=actions(t,ui);const el=byId(ui,"command-palette-list-label-menu-item");
 const scroll=n=>ui.do(()=>{Object.assign(el,{scrollHeight:450,clientHeight:250,scrollTop:n});get("command-palette-list-label-menu-item").onScroll();});
 await scroll(0);get("palette-more-indicator");await scroll(200);assert.ok(!ui.get("palette-more-indicator"));
 await change("palette-search-input","absent");assert.equal(get("palette-search-input")["aria-activedescendant"],undefined);
 await change("palette-search-input","");byId(ui,"palette-search-input").focus();await ui.do(()=>get("palette-action-3").onMouseMove());
 assert.equal(get("palette-action-3")["aria-selected"],true);await click("palette-action-3");assert.deepEqual(effects,["close",3]);
});
