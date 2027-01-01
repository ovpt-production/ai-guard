import assert from "node:assert/strict";
import test from "node:test";
import { OidcSession } from "../src/oidc-session.ts";
import { defaultViewForContext, navDestinations } from "../src/nav-model.ts";
import { humanConfigValue } from "../src/human-display.ts";

test("P1-04: OidcSession fires onBeforeRefresh and exposes renewing=true while refresh is in flight", async () => {
  const events = [];
  let resolveRefresh;
  const fakeFetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/auth/oidc/tokens")) {
      return new Response(
        JSON.stringify({
          version: 1,
          authentication_id: "11111111-1111-4111-8111-111111111111",
          generation: 1,
          token_type: "Bearer",
          access_token: "tok-gen-1-valid-value",
          refresh_token: "ref-gen-1-valid-value",
          expires_at: new Date(Date.now() + 120_000).toISOString(),
          expires_in_seconds: 120,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.endsWith("/auth/oidc/refresh")) {
      events.push(`fetch_refresh:renewing=${session.renewing}`);
      assert.equal(init?.method, "POST");
      await new Promise((r) => {
        resolveRefresh = r;
      });
      return new Response(
        JSON.stringify({
          version: 1,
          authentication_id: "11111111-1111-4111-8111-111111111111",
          generation: 2,
          token_type: "Bearer",
          access_token: "tok-gen-2-valid-value",
          refresh_token: "ref-gen-2-valid-value",
          expires_at: new Date(Date.now() + 120_000).toISOString(),
          expires_in_seconds: 120,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`Unexpected URL ${u}`);
  };

  const mem = new Map([["aiguard.oidc.correlation_token", "a".repeat(64)]]);
  const storage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, v),
    removeItem: (k) => mem.delete(k),
  };

  const session = new OidcSession(
    fakeFetch,
    {
      onBeforeRefresh: () => events.push(`before_refresh:renewing=${session.renewing}`),
      onChange: () => events.push(`change:gen=${session.accessToken?.slice(0, 9)}`),
      onClose: (m) => events.push(`close:${m}`),
    },
    storage,
  );

  await session.redeem();
  assert.equal(session.renewing, false);
  const refreshPromise = session.refresh();
  assert.equal(session.renewing, true);
  assert.equal(events[1], "before_refresh:renewing=true");
  // Wait microtask for fetch to enter
  await Promise.resolve();
  assert.equal(events[2], "fetch_refresh:renewing=true");
  resolveRefresh();
  await refreshPromise;
  assert.equal(session.renewing, false);
  assert.equal(session.accessToken, "tok-gen-2-valid-value");
  session.close();
});

test("P2-01 (UX-S2-02): defaultViewForContext picks approvals for approver-only context without summary_read or sessions", () => {
  const approverOnly = {
    id: "ctx-approver",
    mode: "administration",
    tenant_id: "tenant-a",
    operations: [
      { operation: "launch_approve", permission: "granted", availability: "served" },
    ],
  };
  assert.equal(defaultViewForContext(approverOnly, false), "approvals");
  const nav = navDestinations(approverOnly, false);
  assert.deepEqual(nav.primary, ["approvals", "egress"]);
  assert.equal(nav.admin.includes("providers"), false, "ApproveLaunch-only Administration must not offer providers");
  assert.equal(nav.admin.includes("policies"), false, "ApproveLaunch-only Administration must not offer policies");
  const auditorNav = navDestinations({
    id: "ctx-auditor",
    mode: "administration",
    tenant_id: "tenant-a",
    operations: [
      { operation: "configuration_read", permission: "granted", scope: "tenant", availability: "available" },
    ],
  }, false);
  assert.equal(auditorNav.admin.includes("providers"), true);
  assert.equal(auditorNav.admin.includes("policies"), true);
  assert.equal(defaultViewForContext(null, false), null);
});

test("UX P2-02: humanConfigValue translates mediated_web_and_default_deny in FR and EN", () => {
  assert.equal(humanConfigValue("mediated_web_and_default_deny", "fr"), "Web médié et refus par défaut");
  assert.equal(humanConfigValue("mediated_web_and_default_deny", "en"), "Mediated web, default deny");
});
