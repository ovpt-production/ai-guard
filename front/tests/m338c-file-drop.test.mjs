import {test} from "node:test";
import assert from "node:assert/strict";
import {renderComponent} from "./r2-view-harness.mjs";

const file=(name,size=4)=>new File([new Uint8Array(size)],name,{type:"application/pdf"});
const list=(...items)=>({length:items.length,item:i=>items[i]});
async function upload(t,props) {
  const sent=[],errors=[];
  const ui=await renderComponent("components/ovpt-ui","OvptFileUpload",{
    testId:"upload",label:"Pièce",buttonLabel:"Ajouter",accept:".pdf",maxSizeBytes:4,
    onFilesSelected:files=>sent.push(files.map(x=>x.name)),onValidationError:(code,file)=>errors.push([code,file.name]),...props
  },"fr");
  t.after(()=>ui.close());
  const drop=files=>ui.do(()=>ui.get("upload").onDrop({preventDefault(){},dataTransfer:{files}}));
  return {ui,sent,errors,drop};
}
test("selection reset, exact size threshold, accented filenames, empty and disabled drop",async t=>{
  const {ui,sent,errors,drop}=await upload(t,{multiple:true,hint:"PDF",selectedFiles:["Info.pdf"]});
  await drop(null);await drop(list());
  await ui.do(()=>ui.get("upload").onDragOver({preventDefault(){}}));
  assert.equal(ui.get("upload")["data-dragging"],"true");
  await ui.do(()=>ui.get("upload").onDragLeave());
  assert.equal(ui.get("upload")["data-dragging"],"false");
  const target={files:list(null,file("Conseil & stratégie.pdf"),file("Trop-grand.pdf",5)),value:"file"};
  await ui.do(()=>ui.get("upload-input").onChange({target}));
  assert.equal(target.value,"");
  assert.deepEqual(errors,[["file-too-large","Trop-grand.pdf"]]);
  await ui.change({disabled:true});
  await drop(list(file("Ignored.pdf")));
  assert.deepEqual(sent,[["Conseil & stratégie.pdf"]]);
});
test("M338-AIG-C003 | dropping files must respect the same single-document constraint as the picker",async t=>{
  const {ui,sent,drop}=await upload(t,{});
  assert.equal(ui.get("upload-input").multiple,false);
  await drop(list(file("Nord.pdf"),file("Sud.pdf")));
  assert.ok(sent.flat().length<=1,"single-file control forwarded "+sent.flat().length+" files");
});
