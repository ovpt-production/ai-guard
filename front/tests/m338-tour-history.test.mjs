import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { compileFunction } from "node:vm";
import { stripTypeScriptTypes } from "node:module";
import { buildAiGuardTourSteps } from "../src/components/tour/ai-guard-tour-steps.ts";
import { shouldAutoStartTour } from "../src/components/tour/tour-types.ts";
import { USAGE_PAGE_SIZES } from "../src/admin-model.ts";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("M338-AIG-024 | the personal guided tour must reach the native element in both first-use and existing workspace cards", () => {
  const personal = buildAiGuardTourSteps().find(s => s.id === "personal-unleash-atelier");
  const attr = personal.target.slice(1,-1);
  const view = read("src/views/WorkspacesView.tsx");
  const cards = [...view.matchAll(/<Card\s+[^>]*>/g)].filter(([tag]) => tag.includes(attr));
  assert.equal(cards.length, 2, "both branches should be reachable");
  const primitive = read("src/ui/Card.tsx").split("export function CardHeader")[0];
  const element = primitive.match(/<section\s+[^>]*>/)[0];
  assert.ok(element.includes("data-testid="), "the section forwards its test identifier");
  assert.ok(element.includes("data-tour=") || /\{\.\.\.\w+\}/.test(element),
    "Card accepts the selector at both call sites but drops it on the native section");
});

test("M338-AIG-025 | a product browser scenario explicitly exercises the tour under automation", () => {
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis,"window");
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis,"navigator");
  try {
    Object.defineProperty(globalThis, "window", {configurable:true, value:{location:{search:"", hash:""}}});
    Object.defineProperty(globalThis, "navigator", {configurable:true, value:{webdriver:true}});
    assert.equal(shouldAutoStartTour("ai-guard",false,"personal"),false);
    window.location.search = "?tour=on";
    assert.equal(shouldAutoStartTour("ai-guard",false,"personal"),true);
  } finally {
    if (oldWindow) Object.defineProperty(globalThis,"window",oldWindow); else delete globalThis.window;
    if (oldNavigator) Object.defineProperty(globalThis,"navigator",oldNavigator); else delete globalThis.navigator;
  }
  const specs = readdirSync(new URL("../e2e/", import.meta.url))
    .filter(name=>/^\d\d-.*\.spec\.ts$/.test(name) && !name.includes("security"));
  const tours = specs.filter(file => {
    const source = read("e2e/" + file);
    return /tour=on|header-tour-btn|tour-replay-trigger/.test(source)
      && /ovpt-tour-spotlight|ovpt-tour-popover|ovpt-tour-next/.test(source);
  });
  assert.ok(tours.length > 0, "no explicit tour start and target assertion among " + specs.length + " functional specs");
});

test("M338-AIG-026 | applied period and workspace must survive a copied Usage URL", () => {
  const view = read("src/views/UsageView.tsx");
  const writer = view.match(/function buildUsageUrl\([\s\S]*?\n\}/)[0];
  const reader = view.match(/function readInitialUsageUrl\([\s\S]*?\n\}/)[0];
  const environment = {location: new URL("https://example.invalid/usage?lang=en")};
  const harness = compileFunction(stripTypeScriptTypes(writer + "\n" + reader) +
    "\nreturn [buildUsageUrl,readInitialUsageUrl];", ["window","USAGE_PAGE_SIZES","INITIAL_USAGE_NAVIGATION"]);
  const [build, parse] = harness(environment, USAGE_PAGE_SIZES, {limit:50});
  const filter = {period:"7d", ws:"bureau", trace:"essai"};
  environment.location = new URL(build(10,null,filter), environment.location);
  assert.equal(parse().limit,10);
  const persisted = Object.fromEntries([...environment.location.searchParams].filter(([key])=>Object.hasOwn(filter,key)));
  assert.deepEqual(persisted, filter);
});
