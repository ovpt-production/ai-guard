import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { translateMessage } from "../src/i18n/locales/index.ts";

const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8");
const wizard = read("front/src/components/SuiteProvisionWizardModal.tsx");
const handler = read("src/api/human/m321_suite.rs");

test("M338-AIG-016 | command-palette feedback must resolve in each language", () => {
  const calls = [...read("front/src/App.tsx").matchAll(/\bt\("([\w.:-]+)"/g)];
  assert.ok(calls.length > 10);
  const missing = new Set();
  for (const [,key] of calls) for (const lang of ["fr","en"]) {
    if (translateMessage(lang, key) === key) missing.add(lang + "/" + key);
  }
  assert.deepEqual([...missing], []);
});

test("M338-AIG-017 | badges must classify the statuses actually issued for a successful workspace", () => {
  const actual = [...new Set([...handler.matchAll(/(?:status: |status_out = )"(created|already_exists)"\.to_owned/g)].map(([,s]) => s))];
  assert.ok(actual.includes("created") && actual.includes("already_exists"));
  const rendered = [...wizard.matchAll(/r\.status === "([^"]+)"/g)].map(([,s]) => s);
  const raw = /\{r\.status\}/.test(wizard);
  assert.deepEqual({unrecognized:actual.filter(s=>!rendered.includes(s)), raw}, {unrecognized:[], raw:false});
});

test("M338-AIG-018 | provisioning controls must use the shared design-system primitives", () => {
  const native = [...wizard.matchAll(/<(select)\b|<input\b[^>]*?type="(checkbox)"/g)].map(m=>m[1]??m[2]);
  assert.deepEqual(native, []);
});
