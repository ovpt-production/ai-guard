import {test} from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
import {compileFunction} from "node:vm";
import ts from "typescript";
import {renderComponent,textOf} from "./r2-view-harness.mjs";

const version={version:"26.12.29",build:{id:"local",revision:"a".repeat(40)}};
globalThis.__AI_GUARD_FRONTEND_IDENTITY__=version;

test("startup mounting requires a target and renders the app inside strict mode",()=>{
  const entry=new URL("../src/main.tsx",import.meta.url);
  const {outputText}=ts.transpileModule(readFileSync(entry,"utf8"),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}});
  const init=compileFunction(outputText,["require","document","exports"]);
  const require=createRequire(entry),renders=[];
  const root={}; const App=()=>null;
  const resolve=id=>{
    if(id.endsWith(".css"))return {};
    if(id==="./App.tsx")return {App};
    if(id==="react-dom/client")return {createRoot:el=>({render:tree=>renders.push({el,tree})})};
    return require(id);
  };
  assert.throws(()=>init(resolve,{getElementById:()=>null},{}),/Missing #app/);
  init(resolve,{getElementById:id=>id==="app"?root:null},{});
  assert.equal(renders.length,1);
  assert.equal(renders[0].el,root);
  assert.equal(renders[0].tree.type,require("react").StrictMode);
  assert.equal(renders[0].tree.props.children.type,App);
});
function services(t) {
  let phase=0;
  const calls=[];
  t.mock.method(globalThis,"fetch",async path=>{
    calls.push(path);
    const component=path.includes("gateway")?"gateway":"dashboard";
    if(phase===2&&component==="gateway")return new Response(null,{status:503});
    return Response.json({...version,schema_version:1,product:"ai-guard",component,
      deployment_mode:"local_compose",version:phase===1&&component==="gateway"?"26.12.30":version.version});
  });
  return {calls,advance:()=>phase++};
}
test("service pills share requests, allow refresh and distinguish agreement, divergence and interrupted reads",async t=>{
  const {calls,advance}=services(t);
  const checks=[];
  let opened=0;
  const open=()=>opened++;
  const health=await renderComponent("components","HealthStatusPill",{capabilities:null,onOpenConfiguration:open,onVersionsChecked:v=>checks.push(v)},"fr");
  t.after(()=>health.close());
  const build=await renderComponent("components","BuildIdentityPill",{onOpenConfiguration:open},"fr");
  t.after(()=>build.close());
  await health.do();
  assert.equal(calls.length,2);
  assert.equal(checks.at(-1),true);
  await health.do(()=>health.get("header-health-pill").onClick());
  assert.equal(health.get("health-diagnostic-dialog").open,true);
  advance();
  await health.do(()=>health.get("health-refresh-btn").onClick());
  await health.do();
  assert.equal(calls.length,4);
  assert.equal(checks.at(-1),false);
  await build.do(()=>build.get("build-identity-pill").onClick());
  await build.do(()=>build.get("m321-open-config-from-build").onClick());
  await health.do(()=>health.get("m321-open-config-from-diag").onClick());
  assert.equal(opened,2);
  advance();
  await build.do(()=>build.get("build-identity-btn-refresh").onClick());
  await build.do();
  assert.equal(calls.length,6);
  assert.equal(checks.at(-1),false);
});
for(const [component,id] of [["BuildIdentityPill","build-identity-copy-btn"],["HealthStatusPill","health-identity-copy-btn"]]){
  test("M338-AIG-C007 | "+component+" cannot report copied when no clipboard exists",async t=>{
    services(t);
    const desc=Object.getOwnPropertyDescriptor(navigator,"clipboard");
    Object.defineProperty(navigator,"clipboard",{value:undefined,configurable:true});
    t.after(()=>{if(desc)Object.defineProperty(navigator,"clipboard",desc);else delete navigator.clipboard;});
    const ui=await renderComponent("components",component,{capabilities:null},"fr");
    t.after(()=>ui.close());
    await ui.do(()=>ui.get(component==="BuildIdentityPill"?"build-identity-pill":"header-health-pill").onClick());
    const before=textOf(ui.get(id));
    await ui.do(()=>ui.get(id).onClick());
    assert.equal(textOf(ui.get(id)),before);
  });
}
