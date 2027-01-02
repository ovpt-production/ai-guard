import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { stripTypeScriptTypes } from "node:module";
import { compileFunction } from "node:vm";

function source(path) {
  return readFileSync(new URL("../" + path, import.meta.url), "utf8");
}

test("M338-AIG-005 | a failed business request cannot disappear from the live watchdog", async () => {
  // Isolate the actual listener. Do not initialize the E2E accounts or a live browser.
  const text = source("e2e/helpers/live-stack.ts");
  const handler = text.match(/export async function attachPageWatchdog\([\s\S]*?\n\}/)?.[0];
  const pathFn = text.match(/function safeUrlPath\([\s\S]*?\n\}/)?.[0];
  assert.ok(handler && pathFn);
  const js = stripTypeScriptTypes(pathFn + "\n" + handler.replace(/^export /, ""));
  const attach = compileFunction(js + "\nreturn attachPageWatchdog;", ["LIVE_BASE_URL"])("https://example.invalid");
  const page = Object.assign(new EventEmitter(), { async addInitScript() {} });
  const result = await attach(page);
  const path = "/api/v1/human/persistent-workspaces";
  function deliver(status) {
    page.emit("response", { status: () => status, url: () => "https://example.invalid" + path });
  }
  result.allowNextUnauthorized(path);
  deliver(401);
  deliver(200);
  assert.deepEqual(result.unexpectedHttpErrors, []);
  assert.deepEqual(result.api2xxPaths, [path]);
  const failures = [400, 401, 403, 404, 409, 422, 429, 503];
  failures.forEach(deliver);
  assert.deepEqual(result.unexpectedHttpErrors.map((r) => r.status), failures);
});

test("M338-AIG-006 | losing the export action must fail the CSV and Markdown journey", async () => {
  const script = source("e2e/03-approvals-sessions-journal.spec.ts");
  const start = script.indexOf('const exportMenu = page.getByTestId("journal-export-menu")');
  const end = script.indexOf("await watchdog.assertClean()", start);
  assert.ok(start >= 0 && end > start);
  const block = "return (async () => {\n" + script.slice(start, end) + "\n})();";
  const probe = compileFunction(stripTypeScriptTypes("async function check() {" + block + "}") + "\nreturn check();", ["page", "expect"]);
  const missing = new Error("export unavailable");
  const page = { getByTestId() { return {
    isEnabled: async () => false, click: async () => { throw missing; },
  }; } };
  const expect = () => ({
    toBeEnabled: async () => { throw missing; },
    toBeVisible: async () => { throw missing; },
  });
  await assert.rejects(probe(page, expect), /export unavailable/);
});

test("M338-AIG-007 | the workspace journey must operate the actual Open button", () => {
  const view = source("src/views/SessionsView.tsx");
  const script = source("e2e/05-persistent-sessions-workspaces-and-clumsy-controls.spec.ts");
  const control = view.match(/<Button\s+[^>]*data-testid=\{`pw-open-ui-[^>]+onClick=/);
  assert.ok(control, "Inspect the current workspace Open control");
  const selection = script.match(/const (\w+) = page\.getByTestId\(`pw-open-ui-/);
  assert.ok(selection, "Keep the workspace id correlation");
  assert.ok(script.includes(selection[1] + ".click("), "click the Open button and verify the resulting workspace");
});
