import { test } from "node:test";
import assert from "node:assert/strict";
import { renderComponent } from "./r2-view-harness.mjs";

async function mount(t,name,props) {
  const ui=await renderComponent("components/ovpt-ui",name,{testId:"unit",...props},"fr");
  t.after(()=>ui.close());
  return ui;
}
test("a searchable select skips unavailable options, handles keyboard movement, reset and no matches",async t=>{
  const selected=[];
  const ui=await mount(t,"OvptSelect",{label:"Équipe",value:"",searchable:true,placeholder:"Choisir",options:[
    {value:"a",label:"Atelier",description:"Projets"},
    {value:"b",label:"Bureau",disabled:true},
    {value:"c",label:"Collectif",description:"Édition"},
  ],onChange:v=>selected.push(v)});
  const key=k=>ui.do(()=>ui.get("unit").onKeyDown({key:k,preventDefault(){}}));
  const search=value=>ui.do(()=>ui.get("unit-search").onChange({target:{value}}));
  const active=()=>ui.get("unit")["aria-activedescendant"]?.split("-opt-").at(-1);
  assert.equal(ui.get("unit")["aria-expanded"],false);
  await key("ArrowDown");
  assert.equal(active(),"a");
  for (const [k,v] of [["ArrowDown","c"],["ArrowUp","a"],["ArrowUp","c"],["Home","a"],["End","c"]]) {
    await key(k);assert.equal(active(),v);
  }
  await search("introuvable");
  await key("ArrowDown");
  await key("Enter");
  assert.equal(selected.length,0);
  assert.ok(ui.get("unit-empty"));
  await search("édition");
  assert.equal(active(),"c");
  await key("Enter");
  assert.deepEqual(selected,["c"]);
  assert.equal(ui.get("unit")["aria-expanded"],false);
  await ui.change({value:"c",size:"sm",searchable:false});
  await key("ArrowUp");
  assert.equal(active(),"c");
  await ui.do(()=>ui.get("unit-option-a").onMouseEnter());
  assert.equal(active(),"a");
  await key("Escape");
  assert.equal(ui.get("unit-popover"),undefined);
  await ui.do(()=>ui.get("unit").onClick());
  await ui.do(()=>ui.get("unit-option-a").onClick());
  assert.deepEqual(selected,["c","a"]);
});

test("table empty state, cells and row action refer to the current ID after reordering",async t=>{
  const opened=[];
  const ui=await mount(t,"OvptTable",{rows:[],columns:[
    {key:"name",header:"Titre",rowHeader:true,render:r=>r.name},
    {key:"size",header:"Taille",align:"right",render:r=>r.size},
    {key:"type",header:"Type",align:"center",render:r=>r.kind},
  ],getRowKey:r=>r.id,ariaLabel:"Dossiers",emptyState:"Aucun dossier"});
  assert.equal(ui.text,"Aucun dossier");
  const rows=[{id:"north",name:"Bureau",size:"13",kind:"RH"},{id:"south",name:"Atelier",size:"27",kind:"RD"}];
  await ui.change({rows});
  assert.ok(ui.get("unit-row-north"));
  await ui.change({rows:[...rows].reverse(),caption:"Espaces",dense:true,stickyHeader:true,
    rowTestIdPrefix:"folder",rowAction:{header:"Commande",label:r=>"Ouvrir "+r.name,onClick:r=>opened.push(r.id)}});
  await ui.do(()=>ui.get("folder-north-action").onClick());
  assert.deepEqual(opened,["north"]);
  assert.ok(ui.text.includes("Espaces")&&ui.text.includes("Atelier"));
});

test("an empty state, feedback severity and status badge adapt to the provided action and progress",async t=>{
  const empty=await mount(t,"OvptEmptyState",{title:"Dossiers"});
  assert.equal(empty.get("unit-action"),undefined);
  await empty.change({description:"Aucun résultat",icon:"i",compact:true,action:"Réessayer"});
  assert.equal(empty.get("unit-action").children,"Réessayer");
  const badge=await mount(t,"OvptStatusBadge",{label:"En cours"});
  assert.equal(badge.get("unit-dot"),undefined);
  await badge.change({dot:true,tone:"warning",size:"md",title:"En attente"});
  assert.equal(badge.get("unit-dot")["aria-hidden"],"true");
  let closed=0;
  const toast=await mount(t,"OvptToast",{title:"Bonjour"});
  assert.equal(toast.get("unit").role,"status");
  for(const tone of ["warning","danger"]) {
    await toast.change({description:"Réessayer",tone,onDismiss:()=>closed++,dismissLabel:"Fermer"});
    assert.equal(toast.get("unit").role,"alert");
    await toast.do(()=>toast.get("unit-dismiss").onClick());
  }
  assert.equal(closed,2);
});
test("brand mark provides both themes with consistent alt text and all scales",async t=>{
  const ui=await renderComponent("components","BrandMark",{},"fr");
  t.after(()=>ui.close());
  for(const [props,height] of [[{},"h-8"],[{compact:true},"h-5"],[{size:"lg"},"h-10"]]){
    await ui.change(props);
    const images=ui.nodes.filter(n=>n.tag==="img");
    assert.equal(images.length,2);
    assert.ok(images.every(n=>n.alt==="OVPT · AI-Guard" && n.className.includes(height)));
    assert.deepEqual(images.map(n=>n.src),["/logos/ai-guard-light.png","/logos/ai-guard-dark.png"]);
  }
});
