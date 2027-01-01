import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8");

test("M338-AIG-022 | advertised Claude and Codex choices follow the qualified provider defaults", () => {
  const qualified = read("src/qualify_g07_oauth.rs");
  const registry = read("src/api/human/policy_tools.rs").match(/fn build_ai_providers\([\s\S]*?\n\}/)[0];
  const profiles = [...registry.matchAll(/client: "(claude_code|codex)",\s*auth_mode: "(\w+)",[^}]*?models: vec!\[([^\]]+)\]/g)];
  assert.equal(profiles.length, 4);
  const bad = [];
  for (const [,client,mode,values] of profiles) {
    const models = [...values.matchAll(/"([^"]+)"/g)].map(([,id])=>id);
    const expected = client === "codex" ? "gpt-6-luna" : "claude-haiku-5-5";
    assert.ok(qualified.includes(expected));
    if (!models.includes(expected) || models.some(v=>v.startsWith("claude-sonnet-4-"))) {
      bad.push([client,mode,models]);
    }
  }
  assert.deepEqual(bad, []);
});

test("M338-AIG-023 | the optional demonstration assistant must use the requested low-cost model", () => {
  const src = read("front/e2e/demos/helpers/demo-kit.ts");
  const model = src.match(/"--ai-assistant-model",\s*"([^"]+)"/)?.[1];
  assert.equal(model, "gpt-6-luna");
});
