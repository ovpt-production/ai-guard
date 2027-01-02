import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { frontendIdentity, parseBuildStatus } from "../src/build-identity.ts";
import { resolveOvptSuiteContext } from "../src/components/suite/ovptSuiteContext.ts";
import { buildAiGuardTourSteps } from "../src/components/tour/ai-guard-tour-steps.ts";
import { routeToPath, parseRelativeUrl } from "../src/router.ts";
import { translateMessage } from "../src/i18n/locales/index.ts";

const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8");

test("default deployment lanes route to the expected DAM and Unleash destinations", () => {
  for (const lane of ["cloud","airgap"]) {
    const ctx = resolveOvptSuiteContext({currentApp:"ai-guard",
      location:{hostname:"ai-guard." + lane + ".demo.ovpt.ai",port:"",protocol:"https:"}});
    assert.equal(ctx.lane,lane);
    for (const app of ["dam","unleash"]) assert.equal(ctx.byId[app],"https://" + app + "." + lane + ".demo.ovpt.ai");
    assert.equal(ctx.byId["ops-console"],undefined);
  }
});

test("compact bilingual workspace deep links round-trip including a launch", () => {
  for (const view of ["workspace_detail","workspace_launch"]) {
    const id = "11111111-1111-4111-8111-111111111111";
    const {route} = parseRelativeUrl(routeToPath(view,{workspaceId:id}) + "?lang=en&ws=finance");
    assert.equal(route.view,view);
    assert.equal(route.workspaceId,id);
    assert.deepEqual(route.query,{lang:"en",ws:"finance"});
  }
});

test("the package versions agree and the client rejects an inconsistent service release", () => {
  const version = JSON.parse(read("front/package.json")).version;
  const rust = read("Cargo.toml").match(/^version = "([^"]+)"/m)[1];
  const front = frontendIdentity(version, null, null, rust);
  for (const component of ["gateway","dashboard"]) {
    const response = {schema_version:1, product:"ai-guard", component, ...front, release:"v" + rust};
    assert.equal(parseBuildStatus(response,component).version,version);
    assert.throws(()=>parseBuildStatus({...response,release:"v1.0.0"},component));
  }
});

test("all active guided tour titles, instructions and hints resolve in both languages", () => {
  const steps = buildAiGuardTourSteps({hasPersonalSessionsAccess:true});
  assert.ok(steps.some(s=>s.id==="personal-sessions-tab"));
  for (const step of steps) for (const lang of ["fr","en"]) {
    for (const key of [step.titleKey,step.bodyKey,step.hintKey].filter(Boolean)) {
      assert.notEqual(translateMessage(lang,key),key);
    }
  }
});
