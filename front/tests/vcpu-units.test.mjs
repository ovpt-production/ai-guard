import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { formatPerSecond } from "../src/human-display.ts";
import { shallowView, textOf } from "./r2-view-harness.mjs";

// Exercise the private cell formatter without loading the enclosing dashboard.
const file = new URL("../src/views/UsageView.tsx", import.meta.url);
const tree = ts.createSourceFile("UsageView.tsx", readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
const fn = tree.statements.find(x => ts.isFunctionDeclaration(x) && x.name?.text === "formatVcpuSeconds");
const js = ts.transpileModule(fn.getText(tree), { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
const hint = compileFunction(js.outputText + "\nreturn formatVcpuSeconds;", ["formatPerSecond"])(formatPerSecond);

for (const locale of ["fr", "en"]) {
  const local = s => locale === "fr" ? s.replace(".", ",") : s;

  test("a CPU gauge distinguishes one millicore from zero in " + locale, () => {
    for (const [max, cpu] of [[0, "0"], [1, "0.001"], [4, "0.004"], [5, "0.005"],
      [1999, "1.999"], [2000, "2"], [2001, "2.001"], [200000, "200"]]) {
      const quota = { held_workers: "0", max_active_workers: "3", held_cpu_millis: "0",
        max_cpu_millis: String(max), held_memory_bytes: "0", max_memory_bytes: "3221225472" };
      const ui = shallowView("components/charts/QuotaGaugeChart", "QuotaGaugeChart", { quota }, locale);
      try {
        const nodes = ui.render();
        const label = nodes.find(n => n.tag === "p" && n.title?.includes("mCPU"));
        const name = nodes.find(n => n.role === "img" && n["aria-label"].includes("mCPU"))["aria-label"];
        const visible = "0 vCPU / " + local(cpu) + " vCPU";
        const exact = "0 mCPU / " + max.toLocaleString(locale === "fr" ? "fr-FR" : "en-US") + " mCPU";
        assert.equal(textOf(label), visible, "one millicore must not become zero");
        assert.equal(label.title, exact);
        assert.ok(name.includes(visible + " (" + exact + ")"));
      } finally { ui.close(); }
    }
  });

  test("duration hints retain exact CPU units in " + locale, () => {
    for (const [ns, expected] of [
      [0n, "0"], [1n, "0.000000002"], [249999n, "0.000499998"], [250000n, "0.0005"],
      [250001n, "0.000500002"], [500000n, "0.001"], [1000000000n, "2"], [1000000001n, "2.000000002"],
    ]) {
      assert.equal(hint(String(ns * 2000n), locale), local(expected) + " vCPU·s", "duration " + ns);
    }
    const group = locale === "fr" ? "172\u202f799" : "172,799";
    const fraction = locale === "fr" ? ",999999998" : ".999999998";
    assert.equal(hint(String(86399999999999n * 2000n), locale), group + fraction + " vCPU·s");
  });
}
