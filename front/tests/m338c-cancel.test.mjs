import {test} from "node:test";
import assert from "node:assert/strict";
import {renderComponent} from "./r2-view-harness.mjs";

// UI cancellation and draft handling only. There are no action endpoints in this fixture.
for(const [component,subject,target,reason,cancel] of [
  ["EmergencyContainDrawer","initialTargetId","m321-emergency-target-id","m321-emergency-reason","emergency-contain-btn-cancel"],
  ["SuiteEmergencyRevokeModal","initialSubject","m321-revoke-target","m321-revoke-reason","suite-emergency-revoke-btn-cancel"],
]){
  test("M338-AIG-C008 | "+component+" must not retain an abandoned target when reopened without a selection",async t=>{
    let closed=0;
    const ui=await renderComponent("components",component,{api:{},open:true,onClose:()=>closed++,[subject]:"Bureau Nord"},"fr");
    t.after(()=>ui.close());
    assert.equal(ui.get(target).value,"Bureau Nord");
    await ui.do(()=>ui.get(reason).onChange({target:{value:"Exercice de présentation"}}));
    await ui.do(()=>ui.get(cancel).onClick());
    assert.equal(closed,1);
    await ui.change({open:false});
    await ui.change({open:true,[subject]:""});
    assert.deepEqual({subject:ui.get(target).value,reason:ui.get(reason).value},{subject:"",reason:""});
  });
}

test("M338-AIG-C009 | cancellation and reopening must not silently resubmit a previous workspace draft",async t=>{
  let closed=0;
  const ui=await renderComponent("components","SuiteProvisionWizardModal",{api:{},open:true,onClose:()=>closed++},"en");
  t.after(()=>ui.close());
  assert.equal(ui.get("m321-suite-provision-submit").disabled,true);
  await ui.do(()=>ui.get("m321-provision-name").onChange({target:{value:"Bureau Nord"}}));
  assert.equal(ui.get("m321-provision-slug").value,"bureau-nord");
  assert.equal(ui.get("m321-suite-provision-submit").disabled,false);
  await ui.do(()=>ui.get("suite-provision-wizard-btn-cancel").onClick());
  assert.equal(closed,1);
  await ui.change({open:false});
  await ui.change({open:true});
  assert.deepEqual({draft:ui.get("m321-provision-name").value,disabled:ui.get("m321-suite-provision-submit").disabled},
    {draft:"",disabled:true});
});
