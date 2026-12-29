import assert from "node:assert/strict";
import { test } from "node:test";
import { collect, shallowView, textOf } from "./r2-view-harness.mjs";

for (const locale of ["fr", "en"]) {
  for (const source of ["summary", "telemetry"]) {
    test("chart with zero observations vs one observation, " + source + " " + locale, () => {
      for (const count of [0, 1]) {
        const data = { allow: count, deny: 0, requireApproval: 0 };
        if (source === "summary") data.review = 0;
        const ui = shallowView("components/charts/VerdictDistributionChart", "VerdictDistributionChart", { data }, locale);
        try {
          const nodes = ui.render();
          const rows = nodes.filter(n => n.tag === "li");
          assert.deepEqual(rows.map(n => n.key), ["allow", source === "summary" ? "review" : "require_approval", "deny"]);
          assert.equal(nodes.find(n => n.role === "img")["aria-label"], ui.t("verdictDistribution") + ": " + count);
          assert.ok(nodes.some(n => n.children === ui.t(count ? "verdictTotalLabel" : "verdictEmptyLabel")));
          for (const row of rows) {
            const amount = row.key === "allow" ? count : 0;
            const cells = collect(row.children);
            assert.equal(textOf(cells.find(n => n.tag === "strong")), String(amount));
            const share = textOf(cells.filter(n => n.tag === "span").at(-1));
            assert.equal(share, count ? (amount ? "100%" : "0%") : "—", "no percentage without a denominator");
          }
          const slices = nodes.find(n => n.tag === "Pie").data;
          const hover = nodes.find(n => n.tag === "Tooltip");
          if (!count) {
            assert.deepEqual(slices.map(s => s.key), ["empty"]);
            assert.equal(hover, undefined);
          } else {
            assert.deepEqual(slices.map(s => [s.key, s.value]), [["allow", 1]]);
            assert.equal(hover.content({ active: false, payload: slices }), null);
            assert.equal(hover.content({ active: true }), null);
            assert.equal(hover.content({ active: true, payload: [] }), null);
            assert.ok(textOf(hover.content({ active: true, payload: slices })).includes("1 (100%)"));
          }
        } finally { ui.close(); }
      }
    });
  }
}
