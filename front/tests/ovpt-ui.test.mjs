import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  OVPT_UI_PRIMITIVES_CONTRACT_VERSION,
  ovptCx,
} from "../src/components/ovpt-ui/types.ts";

const FRONT_ROOT = resolve(import.meta.dirname, "..");
const UI_DIR = resolve(FRONT_ROOT, "src/components/ovpt-ui");

const EXPECTED_PRIMITIVES = [
  "OvptSelect",
  "OvptModal",
  "OvptDrawer",
  "OvptTable",
  "OvptFileUpload",
  "OvptEmptyState",
  "OvptToast",
  "OvptStatusBadge",
];

test("OVPT-UI-PRIMITIVES-v1 exports contract version and ovptCx handles all falsy/truthy branches", () => {
  assert.equal(OVPT_UI_PRIMITIVES_CONTRACT_VERSION, "1.0.0");
  assert.equal(ovptCx("alpha", false, null, undefined, "", "   ", "  beta  "), "alpha beta");
  assert.equal(ovptCx(), "");
});

test("OVPT-UI-PRIMITIVES-v1 declares all 8 primitives extending OvptRequiredTestIdProps with compile-time @ts-expect-error contract", () => {
  const indexSrc = readFileSync(resolve(UI_DIR, "index.ts"), "utf8");
  const contractSrc = readFileSync(resolve(UI_DIR, "ovpt-ui.contract.tsx"), "utf8");
  const cssSrc = readFileSync(resolve(UI_DIR, "ovpt-ui.css"), "utf8");

  for (const name of EXPECTED_PRIMITIVES) {
    assert.ok(indexSrc.includes(name), `index.ts must export ${name}`);
    const compSrc = readFileSync(resolve(UI_DIR, `${name}.tsx`), "utf8");
    assert.ok(
      compSrc.includes("extends OvptRequiredTestIdProps"),
      `${name}.tsx must extend OvptRequiredTestIdProps (mandatory testId: string)`,
    );
    assert.ok(
      compSrc.includes("data-testid={testId}"),
      `${name}.tsx must bind data-testid={testId}`,
    );
    assert.ok(
      contractSrc.includes(`@ts-expect-error OVPT-UI-PRIMITIVES-v1: testId is required on ${name}`),
      `ovpt-ui.contract.tsx must lock compile-time required testId for ${name}`,
    );
  }

  assert.doesNotMatch(cssSrc, /#[0-9a-fA-F]{3,8}\b/, "ovpt-ui.css must contain zero raw hex colors");
  assert.doesNotMatch(cssSrc, /\brgba?\s*\(/i, "ovpt-ui.css must contain zero raw rgb/rgba colors");
  assert.doesNotMatch(cssSrc, /\bcolor-mix\s*\(/i, "ovpt-ui.css must not use color-mix()");
});
