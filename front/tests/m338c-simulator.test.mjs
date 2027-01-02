import {test} from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";

// The application exports both views from a single file. Make both named
// exports reachable by the test host. The fixture never contacts a service.
const harness=new URL("./r2-view-harness.mjs",import.meta.url).href;
const hook=registerHooks({load(url,c,next) {
  const result=next(url,c);
  if(url!==harness)return result;
  const source=Buffer.from(result.source).toString()
    .replace("function ensureDomHost()","export function ensureDomHost()")
    .replace("DropdownMenu: widget, Tabs: widget,","RadixSelect: wrapped('RadixSelect'), DropdownMenu: widget, Tabs: widget,")
    .replace('compiledFullView(folder + "/" + name,','compiledFullView(folder + "/" + (name==="PolicySimulatorWorkspace"?"ActionSimulatorModal":name),');
  return {...result,source};
}});
const {renderComponent,textOf,ensureDomHost}=await import(harness);
hook.deregister();
ensureDomHost();

const verdict=(target,status="require_approval")=>({
  verdict:status,summary_fr:"Analyse "+target,summary_en:"Review "+target,reason_code:"review",
  checks:[{layer:"model",outcome:status,message_fr:"Démonstration",message_en:"Demonstration"}],
});
const explanation=valid=>({
  source:"deterministic",provider_label:null,
  explanation_fr:"Proposition à relire",explanation_en:"Review the proposal",
  root_causes:[{code:"review",message_fr:"Cause",message_en:"Cause"}],
  server_validation:{valid,errors:valid?[]:[{code:"missing",field:"name",message_fr:"Nom requis",message_en:"Name required",suggested_fix:"Nord"}],
    warnings:[{code:"delay",field:"time",message_fr:"En attente",message_en:"Waiting"}]},
  proposed_destinations:[{host:"demo.invalid",port:443,protocol:"https"}],
});

async function setup(t,extra={},modal=false){
  const submissions=[],requests=[],handoffs=[],seen=[];
  const api={
    simulatePolicy:async form=>{submissions.push(form);return verdict(form.target);},
    explainPolicy:async form=>{requests.push(form);return explanation(true);},
  };
  window.location=new URL("https://example.invalid/simulator");
  window.history={replaceState(a,b,url){window.location=new URL(url,window.location);}};
  const ui=await renderComponent("components",modal?"ActionSimulatorModal":"PolicySimulatorWorkspace",{
    api,open:true,capabilities:null,syncUrl:true,
    onSimulated:()=>seen.push("result"),onClose:()=>seen.push("close"),
    onOpenEgressWithHosts:rows=>handoffs.push(rows),...extra,
  },"fr");
  t.after(()=>ui.close());
  function get(id) {const n=ui.get(id);assert.ok(n,id);return n;}
  const click=id=>ui.do(()=>get(id).onClick());
  const type=value=>ui.do(()=>get("simulator-target-input").onChange({target:{value}}));
  return {ui,api,get,click,type,submissions,requests,handoffs,seen};
}

test("edit, submit, inspect, request an explanation, transfer a draft, replay and change language",async t=>{
  const {ui,get,click,type,submissions,requests,handoffs,seen}=await setup(t);
  assert.ok(get("simulator-empty-result"));
  await type("  ");
  await ui.do(()=>get("action-simulator-form-presets-title").onSubmit({preventDefault(){}}));
  assert.equal(submissions.length,0);
  assert.equal(get("simulator-error").role,"alert");
  await type("demo.invalid:443");
  await ui.do(()=>get("simulator-isolation-select").onValueChange("standard"));
  await ui.do(()=>{get("simulator-run-btn").onClick();get("simulator-run-btn").onClick();});
  assert.equal(submissions.length,1);
  assert.equal(submissions[0].isolation_mode,"standard");
  assert.ok(ui.text.includes("Analyse demo.invalid:443"));
  assert.equal(get("simulator-trace-details").tag,"details");
  assert.equal(get("action-simulator-disclosure-trace-summary").tag,"summary");
  await click("simulator-ai-explain-btn");
  assert.equal(requests[0].target,"demo.invalid:443");
  assert.equal(handoffs.length,0);
  assert.ok(ui.text.includes("Proposition à relire"));
  assert.ok(get("simulator-validation-warnings"));
  await ui.locale("en");
  assert.ok(ui.text.includes("Review the proposal"));
  await click("simulator-apply-to-egress-btn");
  assert.deepEqual(handoffs,[explanation(true).proposed_destinations]);
  await click("m321-simulator-allow-host-btn");
  assert.deepEqual(handoffs[1],handoffs[0]);
  const replay=ui.nodes.find(n=>n["data-testid"]?.startsWith("m321-sim-replay-"));
  await type("other.invalid");
  assert.equal(ui.get("simulator-result"),undefined);
  await ui.do(()=>replay.onClick());
  assert.equal(get("simulator-target-input").value,"demo.invalid:443");
  assert.deepEqual(seen,["result"]);
});

test("hand off only validated proposals and ignore a response from the previous editable target",async t=>{
  const {ui,api,get,click,type,handoffs}=await setup(t);
  const old=Promise.withResolvers();
  api.simulatePolicy=()=>old.promise;
  await type("office.invalid");
  await click("simulator-run-btn");
  await type("new.invalid");
  await ui.do(()=>old.resolve(verdict("office.invalid")));
  assert.equal(ui.get("simulator-result"),undefined);
  api.simulatePolicy=async form=>verdict(form.target,"deny");
  api.explainPolicy=async()=>explanation(false);
  await click("simulator-run-btn");
  await click("simulator-ai-explain-btn");
  assert.ok(get("simulator-validation-errors"));
  assert.equal(ui.get("simulator-apply-to-egress-btn"),undefined);
  assert.equal(handoffs.length,0);
  api.explainPolicy=async()=>{throw new TypeError("indisponible");};
  await click("simulator-ai-explain-btn");
  assert.equal(get("action-simulator-alert").role,"alert");
  assert.equal(ui.get("simulator-apply-to-egress-btn"),undefined);
});

test("select a supplied action, a matching host, a preset and a known path without changing any service",async t=>{
  const capabilities={catalog:{action_kinds:[
    {id:"network_connect",aliases:[],target_kind:"host_port",label_fr:"Service",label_en:"Service",example_target:"demo.invalid:443"},
    {id:"document",aliases:[],target_kind:"path",label_fr:"Document",label_en:"Document",example_target:"Rapport.pdf"},
  ],known_hosts:[{host:"demo.invalid",port:443,label_fr:"Portail",label_en:"Portal",category:"workspace"}]}};
  const {ui,api,get,click,submissions}=await setup(t,{capabilities});
  await ui.do(()=>get("simulator-target-combobox").onChange("demo.invalid:443"));
  await click("simulator-run-btn");
  assert.equal(submissions[0].target,"demo.invalid:443");
  await ui.do(()=>get("simulator-action-kind").onChange("document"));
  assert.equal(get("simulator-target-input").value,"Rapport.pdf");
  assert.equal(ui.get("simulator-result"),undefined);
  api.simulatePolicy=async form=>verdict(form.target,"allow");
  await click("simulator-run-btn");
  assert.ok(ui.text.includes("Analyse Rapport.pdf"));
  assert.equal(ui.get("simulator-ai-explain-btn"),undefined);
  await click("m321-sim-preset-github_api");
  assert.equal(get("m321-sim-preset-github_api")["aria-pressed"],true);
  assert.equal(ui.get("simulator-result"),undefined);
});

test("modal run triggers one simulation and the close command returns to the parent",async t=>{
  const {get,click,seen,submissions}=await setup(t,{initialTarget:"office.invalid"},true);
  assert.equal(get("action-simulator-modal").open,true);
  await click("simulator-run-btn");
  assert.equal(submissions.length,1);
  await click("action-simulator-btn-close");
  assert.deepEqual(seen,["result","close"]);
});

test("M338-AIG-C011 | replacing the incoming target invalidates the previous result and history actions",async t=>{
  const {ui,get,click}=await setup(t,{initialTarget:"alpha.invalid"});
  await click("simulator-run-btn");
  assert.ok(textOf(get("simulator-result-summary")).includes("alpha.invalid"));
  await ui.change({initialTarget:"bravo.invalid"});
  assert.equal(get("simulator-target-input").value,"bravo.invalid");
  assert.equal(!!ui.get("simulator-result-summary"),false,"prior decision retained under new incoming target");
});

test("M338-AIG-C012 | failed explanation refresh must not offer a stale proposal as current",async t=>{
  const {ui,api,get,click,type}=await setup(t);
  await type("demo.invalid:443");
  await click("simulator-run-btn");
  await click("simulator-ai-explain-btn");
  assert.ok(get("simulator-apply-to-egress-btn"));
  api.explainPolicy=async()=>{throw new TypeError("indisponible");};
  await click("simulator-ai-explain-btn");
  assert.equal(get("action-simulator-alert").role,"alert");
  assert.ok(!ui.get("simulator-apply-to-egress-btn")||ui.get("simulator-apply-to-egress-btn").disabled,
    "the previous proposal still offers an enabled transfer beside the refresh failure");
});

test("cancel the in-flight explanation, retain only the last six different examples, and clear unknown selections",async t=>{
  const {ui,api,get,click,type,submissions}=await setup(t);
  const old=Promise.withResolvers();
  api.explainPolicy=()=>old.promise;
  await type("ancien.invalid");
  await click("simulator-run-btn");
  await click("simulator-ai-explain-btn");
  await type("prochain.invalid");
  await ui.do(()=>old.resolve(explanation(true)));
  assert.equal(ui.get("simulator-ai-result"),undefined);
  for(let i=0;i<7;i++){
    await type("exemple-"+i+".invalid");
    await click("simulator-run-btn");
  }
  assert.equal(submissions.length,8);
  const replays=ui.nodes.filter(n=>n["data-testid"]?.startsWith("m321-sim-replay-"));
  assert.equal(replays.length,6);
  await ui.do(()=>replays.at(-1).onClick());
  assert.equal(get("simulator-target-input").value,"exemple-1.invalid");
  await ui.do(()=>get("simulator-action-kind").onChange("retired_example"));
  assert.equal(get("simulator-unknown-action-warning").role,"alert");
  assert.equal(get("simulator-run-btn").disabled,true);
  await ui.do(()=>get("action-simulator-form-presets-title").onSubmit({preventDefault(){}}));
  assert.equal(submissions.length,8);
  assert.equal(get("simulator-error").role,"alert");
});
