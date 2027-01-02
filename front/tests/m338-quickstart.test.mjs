import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

const root = new URL("../../", import.meta.url);
const read = path => readFileSync(new URL(path, root), "utf8");
const make = read("Makefile") + "\n" + read("mk/stacks.mk");
const guides = ["README.md","README.fr.md","docs/quickstart.md","docs/quickstart.en.md","examples/README.md","examples/README.fr.md"];

test("M338-AIG-019 | onboarding links and local screenshots must exist in the distributed checkout", () => {
  const missing = [];
  for (const file of guides) {
    for (const [,path] of read(file).matchAll(/\]\(([^)# ]+)/g)) {
      if (/^[a-z]+:/i.test(path)) continue;
      if (!existsSync(new URL(path, new URL(file, root)))) missing.push(file + " -> " + path);
    }
  }
  assert.deepEqual(missing, []);
});

test("M338-AIG-020 | every installation target advertised by the bilingual README must be defined", () => {
  const targets = new Set([...make.matchAll(/^([\w-]+):/gm)].map(([,name])=>name));
  const unknown = [];
  for (const file of ["README.md","README.fr.md"]) {
    for (const [,name] of read(file).matchAll(/\x60(?:make )?((?:docker-local-|podman-local-|example-|up-)[\w-]+|doctor|quickstart|demo|examples|up|down|help|help-advanced)\x60/g)) {
      if (!targets.has(name)) unknown.push(file + " -> " + name);
    }
  }
  assert.deepEqual(unknown, []);
});

test("M338-AIG-021 | the Node version recommended by doctor must satisfy the frontend minimum", () => {
  const required = JSON.parse(read("front/package.json")).engines.node;
  const recommendation = make.match(/installez Node ([\d.]+)\+/)?.[1];
  if (!recommendation) return assert.ok(make.includes(required));
  const minimum = required.match(/^>=(\d+)\.(\d+)\.(\d+)$/);
  assert.ok(minimum);
  const number = s => s.split(".").reduce((n,part,i)=>n + Number(part) * 1000 ** (2-i), 0);
  assert.ok(number(recommendation) >= number(required.slice(2)), "doctor: " + recommendation + "+; package: " + required);
});
