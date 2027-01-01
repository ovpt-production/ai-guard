import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compileFunction } from "node:vm";
import { setImmediate } from "node:timers/promises";
import ts from "typescript";
import { HumanApiClient, HumanApiError, HumanSuperseded } from "../src/human-api.ts";
import { HumanContractError } from "../src/human-model.ts";
import { OidcSessionError } from "../src/oidc-session.ts";
import { formatControlMessageForLocale } from "../src/human-messages.ts";
import { translateMessage } from "../src/i18n/locales/index.ts";
import { OVPT_ALLOWED_APP_IDS } from "../src/components/suite/ovptSuiteContext.ts";
import { renderComponent } from "./r2-view-harness.mjs";
import { identity, errorResponse } from "./human-fixtures.mjs";

// Exercise the application handlers without booting OIDC or a DOM shell.
// Extract complete functions from the TSX syntax tree; invoke the switcher via React.
const tree = ts.createSourceFile("App.tsx", readFileSync(new URL("../src/App.tsx",import.meta.url),"utf8"),
  ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
function shellFunction(key, state) {
  let found;
  function visit(n) {
    if (ts.isVariableDeclaration(n) && n.name.getText(tree)===key) {
      const init=n.initializer;
      found=ts.isCallExpression(init)?init.arguments[0]:init;
    }
    if (ts.isFunctionDeclaration(n) && n.name?.text===key) found=n;
    if (key==="pendingEffect" && ts.isCallExpression(n) && n.expression.getText(tree)==="useEffect" &&
      n.arguments[0].getText(tree).includes("const loadPending =")) found=n.arguments[0];
    ts.forEachChild(n,visit);
  }
  visit(tree);
  assert.ok(found,key);
  const compiled=ts.transpileModule("const callback=("+found.getText(tree)+");",
    {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
  return compileFunction(compiled+"\nreturn callback;",Object.keys(state))(...Object.values(state));
}
const errorMessage=shellFunction("errorMessage",{HumanApiError,HumanContractError,OidcSessionError,
  formatControlMessageForLocale,translateMessage});
const noop=()=>{};
function session(t,fetcher,handlers={}) {
  const api=new HumanApiClient("fixture",{onAuthentication:noop,onContextInvalidated:noop,...handlers},fetcher);
  t.after(()=>api.close());
  return api;
}

test("M338-AIG-B014 | switching between two admin contexts must retire the previous pending badge on an outage",async t=>{
  const id=identity();
  id.contexts.push({...id.contexts.find(c=>c.id==="context-admin"),id:"admin-next",tenant_id:"tenant-b"});
  const calls=[];
  const api=session(t,async(path,options)=>{
    if(path==="/api/v1/human/identity") return Response.json(id);
    assert.equal(path,"/api/v1/human/suite/approvals-feed");
    calls.push(options.headers["X-AiGuard-Context"]);
    if(calls.length===2) throw new TypeError("disconnected");
    return Response.json({items:[],total_pending:7,sources:[{app:"hector",total_pending:7}]});
  });
  const verified=await api.identity();
  let active=api.selectContext("context-admin");
  let pending={total:0,byApp:{}};
  const common={apiRef:{current:api},ssoRenewing:false,setSuitePending:v=>pending=v,OVPT_ALLOWED_APP_IDS};
  const load=()=>shellFunction("pendingEffect",{...common,context:active,isAdminContext:true})();
  const stop=load();
  await setImmediate();
  const ui=await renderComponent("components/suite","OvptAppSwitcher",{
    currentApp:"ai-guard",t:(k,p)=>translateMessage("fr",k,p),overrides:{hector:"https://example.invalid"},
    pendingTotal:pending.total,pendingByApp:pending.byApp,
  },"fr");
  t.after(()=>ui.close());
  const badge=()=>ui.get("ovpt-app-switcher-pending-badge")?.children;
  assert.equal(Number(badge()),7);
  stop();
  const select=shellFunction("handleSelectContext",{
    ...common,identityRef:{current:verified},renewalConfirmationRequiredRef:{},contextRef:{},
    saveSelectedContextId:noop,toast:{clear:noop,error:assert.fail},setContext:v=>active=v,
    setRuntimeCaps:noop,setApprovalsBadge:noop,setSimulatorOpen:noop,setHealthOpen:noop,
    setEmergencyContainOpen:noop,setProvisionWizardOpen:noop,setEmergencyRevokeOpen:noop,
    setInterruptedSession:noop,setUsageNavigation:noop,INITIAL_USAGE_NAVIGATION:{},
    resolveLandingForContext:noop,errorMessage,locale:"fr",
  });
  select({id:"admin-next"});
  assert.equal(active.id,"admin-next");
  const stop2=load();
  await setImmediate();
  stop2();
  assert.deepEqual(calls,["context-admin","admin-next"]);
  await ui.change({pendingTotal:pending.total,pendingByApp:pending.byApp});
  assert.equal(badge(),undefined,"the previous context count remains on the rendered switcher");
});

test("M338-AIG-B015 | a superseded identity refresh must not replace a more recent success with an error",async t=>{
  const late=Promise.withResolvers();
  let calls=0,displayed,alert;
  const api=session(t,async()=>++calls===1?late.promise:Response.json(identity()));
  const refresh=shellFunction("refreshIdentity",{apiRef:{current:api},ssoRenewing:false,setIdentityLoading:noop,
    setIdentityError:v=>alert=v,setIdentity:v=>displayed=v,setReadBudgetStopped:noop,
    errorMessage,HumanSuperseded,locale:"fr",toast:{error:noop}});
  const slow=refresh();
  await refresh();
  assert.ok(displayed.contexts.length>0);
  assert.equal(alert,null);
  late.resolve(Response.json(identity()));
  await slow;
  assert.equal(calls,2);
  assert.equal(alert,null);
});

test("M338-AIG-B016 | an operator probe overtaken by a new SSE exhaustion may not silently resume reads",async t=>{
  const late=Promise.withResolvers();
  let requests=0,stops=0,stream,identities=0;
  const api=session(t,async(path)=>{
    if(path==="/api/v1/human/identity") return ++identities===1?Response.json(identity()):late.promise;
    if(path.includes("/stream?"))return new Response(new ReadableStream({start(controller){stream=controller;}}),
      {headers:{"Content-Type":"text/event-stream"}});
    requests++;
    return errorResponse(429,"audit_read_budget_exhausted","contact_operator");
  },{onReadBudgetExhausted:()=>stops++});
  await api.identity();
  api.selectContext("context-admin");
  const live=api.listen({view:"metadata"},new AbortController().signal,noop,noop);
  await assert.rejects(api.suiteApprovalsFeed(),{status:429});
  assert.equal(api.readBudgetStopped,true);
  await assert.rejects(api.suiteApprovalsFeed(),{status:429});
  assert.equal(requests,1);
  api.allowReadAfterOperatorAction();
  const outstanding=api.identity();
  assert.equal(identities,2);
  const event={error:{code:"audit_read_budget_exhausted",message:"Budget atteint",retry_action:"contact_operator"}};
  stream.enqueue(new TextEncoder().encode("event: error\ndata: "+JSON.stringify(event)+"\n\n"));
  await assert.rejects(live,{status:429});
  assert.equal(stops,2);
  assert.equal(api.readBudgetStopped,true);
  late.resolve(Response.json(identity()));
  await outstanding;
  const stillStopped=api.readBudgetStopped;
  await assert.rejects(api.suiteApprovalsFeed(),{status:429});
  assert.deepEqual({stillStopped,requests},{stillStopped:true,requests:1});
});
