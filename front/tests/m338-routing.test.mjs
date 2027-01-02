import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveOvptSuiteContext, buildSuiteDeepLink, parseSuiteInboundContext,
} from "../src/components/suite/ovptSuiteContext.ts";
import { saveReturnTo, consumeReturnTo, parseRelativeUrl } from "../src/router.ts";
import { createSseParser } from "../src/sse.ts";

const resolve = (hostname, overrides = {}) => resolveOvptSuiteContext({
  currentApp: "ai-guard", location: {protocol:"https:", hostname, port:""}, overrides,
});

test("M338-AIG-013 | retain a supported bilingual suite query through a login round trip", () => {
  const ctx = resolve("ai-guard.cloud.demo.ovpt.ai");
  const values = new Map();
  const storage = {
    getItem:key=>values.get(key) ?? null,
    setItem:(key,v)=>values.set(key,v),
    removeItem:key=>values.delete(key),
  };
  for (const q of ["courrier", "é".repeat(90)]) {
    const link = new URL(buildSuiteDeepLink(ctx, "ai-guard", "/audit", {
      from:"dam", return:"https://dam.cloud.demo.ovpt.ai/documents/123",
      ws:"bureau", q, lang:"fr",
    }));
    assert.equal(parseSuiteInboundContext(link.search, ctx).q, q);
    const {route,search} = parseRelativeUrl(link.pathname + link.search);
    const canonical = route.pathname + search;
    saveReturnTo(canonical, storage);
    assert.ok(consumeReturnTo(storage) === canonical, "lost the supported " + q.length + "-character query across login");
    assert.equal(consumeReturnTo(storage), null);
  }
});

for (const [source, target] of [
  ["ai-guard.airgap.demo.ovpt.ai", "https://dam.cloud.demo.ovpt.ai"],
  ["ai-guard-airgap.qa.k8s.home.arpa", "https://dam.qa.k8s.home.arpa"],
]) {
  test("M338-AIG-014 | an explicit target may not change lane from " + source, () => {
    const normal = resolve(source);
    assert.equal(normal.lane, "airgap");
    assert.match(normal.byId.dam, /airgap/);
    const configured = resolve(source, {dam:target});
    const url = buildSuiteDeepLink(configured, "dam", "/documents", {ws:"bureau"});
    assert.ok(!url || new URL(url).hostname.includes("airgap"), "unexpected link " + url);
  });
}

test("M338-AIG-015 | enforce the SSE payload byte limit while assembling UTF-8 fragments", () => {
  const received = [];
  const parser = createSseParser(({data}) => received.push(data), 64);
  parser.feed("data: " + "é".repeat(32) + "\n\n");
  assert.deepEqual(received, ["é".repeat(32)]);
  parser.feed("data: " + "é".repeat(32));
  assert.throws(() => parser.feed("x\n\n"), /volumineux/i);
});
