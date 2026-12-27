import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LOCALE_STORAGE_KEY,
  MANUAL_LOGOUT_STORAGE_KEY,
  OIDC_AUTO_ATTEMPTED_KEY,
  RETURN_TO_STORAGE_KEY,
  clearManualLogout,
  clearOidcAutoAttempted,
  consumeReturnTo,
  hasOidcAutoAttempted,
  isAdminOnlyView,
  isLoopbackHostname,
  isManualLogout,
  markManualLogout,
  markOidcAutoAttempted,
  navDestinationToView,
  parseRoute,
  readStoredLocale,
  routeToPath,
  sanitizeReturnTo,
  saveReturnTo,
  viewToNavDestination,
  writeStoredLocale,
} from "../src/router.ts";
import { defaultViewForContext, navDestinations } from "../src/nav-model.ts";
import { HumanApiClient, HumanApiError } from "../src/human-api.ts";
import { HumanContractError } from "../src/human-model.ts";
import { catalogue, context, identity, uuid } from "./human-fixtures.mjs";

function makeMemoryStorage(throwOnRead = false, throwOnWrite = false) {
  const map = new Map();
  return {
    map,
    getItem(k) {
      if (throwOnRead) throw new Error("storage read blocked");
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      if (throwOnWrite) throw new Error("storage write blocked");
      map.set(k, String(v));
    },
    removeItem(k) {
      if (throwOnWrite) throw new Error("storage remove blocked");
      map.delete(k);
    },
  };
}

test("UX-30 router: parseRoute & routeToPath cover 100% of canonical static, dynamic, alias, and legacy routes", () => {
  const staticPairs = [
    ["/", "root"],
    ["/login", "login"],
    ["/auth/oidc/complete", "oidc_complete"],
    ["/contexts", "contexts"],
    ["/workspaces", "workspaces"],
    ["/overview", "overview"],
    ["/simulator", "simulator"],
    ["/approvals", "approvals"],
    ["/egress", "egress"],
    ["/egress/new", "egress_new"],
    ["/policies", "policies"],
    ["/providers", "providers"],
    ["/audit", "journal"],
    ["/supervision", "supervision"],
    ["/users", "memberships"],
    ["/usage", "usage"],
    ["/configuration", "configuration"],
  ];

  for (const [path, view] of staticPairs) {
    const parsed = parseRoute(path);
    assert.equal(parsed.view, view);
    assert.equal(parsed.pathname, path);
    assert.equal(parsed.isLegacyRedirect, false);
    assert.equal(routeToPath(view), path);
  }

  // Trailing slash, leading slash normalization, and query params
  assert.equal(parseRoute("").view, "root");
  assert.equal(parseRoute("///").pathname, "/");
  assert.equal(parseRoute("overview/").view, "overview");
  assert.equal(parseRoute("/simulator/", "?action=network_connect&mode=strict").query.action, "network_connect");
  assert.equal(parseRoute("/simulator", "action=local_read").query.action, "local_read");

  // Legacy path aliases
  assert.deepEqual(parseRoute("/sessions"), { view: "workspaces", pathname: "/workspaces", query: {}, isLegacyRedirect: true });
  assert.deepEqual(parseRoute("/journal"), { view: "journal", pathname: "/audit", query: {}, isLegacyRedirect: true });
  assert.deepEqual(parseRoute("/memberships"), { view: "memberships", pathname: "/users", query: {}, isLegacyRedirect: true });

  // Legacy #view= and ?view= redirects
  const hashRedirect = parseRoute("/", "", "#view=overview&lang=fr");
  assert.equal(hashRedirect.view, "overview");
  assert.equal(hashRedirect.pathname, "/overview");
  assert.equal(hashRedirect.isLegacyRedirect, true);

  const queryRedirect = parseRoute("/", "?view=sessions&q=foo", "");
  assert.equal(queryRedirect.view, "workspaces");
  assert.equal(queryRedirect.pathname, "/workspaces");
  assert.equal(queryRedirect.query.q, "foo");
  assert.equal(queryRedirect.query.view, undefined);
  assert.equal(queryRedirect.isLegacyRedirect, true);

  // Unknown path with legacy hash vs unknown path without hash
  assert.equal(parseRoute("/unknown-page", "", "#view=journal").view, "journal");
  const unknownPage = parseRoute("/unknown-page", "", "#foo=bar");
  assert.equal(unknownPage.view, "not_found");
  assert.equal(unknownPage.unknownPath, "/unknown-page");
  assert.equal(parseRoute("/", "", "#view=nonexistent").view, "root");
  assert.equal(parseRoute("/", "?view=nonexistent").view, "root");

  // Dynamic routes: /workspaces/:id, /workspaces/:id/launch, /audit/:eventId
  const wsDetail = parseRoute(`/workspaces/${uuid}`);
  assert.equal(wsDetail.view, "workspace_detail");
  assert.equal(wsDetail.workspaceId, uuid);
  assert.equal(routeToPath("workspace_detail", { workspaceId: uuid }), `/workspaces/${uuid}`);
  assert.equal(routeToPath("workspace_detail"), "/workspaces");

  const wsLaunch = parseRoute(`/workspaces/${uuid}/launch`);
  assert.equal(wsLaunch.view, "workspace_launch");
  assert.equal(wsLaunch.workspaceId, uuid);
  assert.equal(routeToPath("workspace_launch", { workspaceId: uuid }), `/workspaces/${uuid}/launch`);
  assert.equal(routeToPath("workspace_launch"), "/workspaces");

  const auditEv = parseRoute(`/audit/${uuid}`);
  assert.equal(auditEv.view, "journal_event");
  assert.equal(auditEv.eventId, uuid);
  assert.equal(routeToPath("journal_event", { eventId: uuid }), `/audit/${uuid}`);
  assert.equal(routeToPath("journal_event"), "/audit");

  // Invalid / malformed URI segments resolve explicitly to not_found (AUI-3550)
  assert.equal(parseRoute("/workspaces/%E0%A4%A/launch").view, "not_found");
  assert.equal(parseRoute("/workspaces/%E0%A4%A").view, "not_found");
  assert.equal(parseRoute("/audit/%E0%A4%A").view, "not_found");
  assert.equal(parseRoute("/workspaces/-invalid").view, "not_found");
  assert.equal(parseRoute("/workspaces/-invalid/launch").view, "not_found");
  assert.equal(parseRoute("/audit/-invalid").view, "not_found");
});

test("UX-25 & UX-30 router: RBAC admin-only view classification & nav destination mapping", () => {
  for (const v of ["overview", "simulator", "approvals", "egress", "egress_new", "policies", "providers", "journal", "journal_event", "supervision", "memberships", "usage", "configuration"]) {
    assert.equal(isAdminOnlyView(v), true, `${v} must be admin-only`);
  }
  for (const v of ["root", "login", "oidc_complete", "contexts", "workspaces", "workspace_detail", "workspace_launch"]) {
    assert.equal(isAdminOnlyView(v), false, `${v} must be allowed for standard users`);
  }

  assert.equal(navDestinationToView("sessions"), "workspaces");
  assert.equal(navDestinationToView("overview"), "overview");
  assert.equal(navDestinationToView("providers"), "providers");
  assert.equal(navDestinationToView("policies"), "policies");
  assert.equal(navDestinationToView("simulator"), "simulator");

  assert.equal(viewToNavDestination("workspaces"), "sessions");
  assert.equal(viewToNavDestination("workspace_detail"), "sessions");
  assert.equal(viewToNavDestination("workspace_launch"), "sessions");
  assert.equal(viewToNavDestination("egress_new"), "egress");
  assert.equal(viewToNavDestination("journal_event"), "journal");
  assert.equal(viewToNavDestination("providers"), "providers");
  assert.equal(viewToNavDestination("policies"), "policies");
  assert.equal(viewToNavDestination("simulator"), "simulator");
  assert.equal(viewToNavDestination("login"), null);
  assert.equal(viewToNavDestination("root"), null);
});

test("UX-02 router: anti-open-redirect sanitizeReturnTo, OIDC flags, loopback check, and locale storage", () => {
  assert.equal(sanitizeReturnTo("/workspaces"), "/workspaces");
  assert.equal(sanitizeReturnTo("/simulator?action=network_connect"), "/simulator?action=network_connect");
  assert.equal(sanitizeReturnTo(null), null);
  assert.equal(sanitizeReturnTo(undefined), null);
  assert.equal(sanitizeReturnTo(""), null);
  assert.equal(sanitizeReturnTo("https://evil.example/"), null);
  assert.equal(sanitizeReturnTo("//evil.example/path"), null);
  assert.equal(sanitizeReturnTo("/\\evil.example"), null);
  assert.equal(sanitizeReturnTo("/workspaces\nSet-Cookie:x"), null);
  assert.equal(sanitizeReturnTo("/" + "a".repeat(600)), null);
  assert.equal(sanitizeReturnTo("/login"), null);
  assert.equal(sanitizeReturnTo("/login/callback"), null);
  assert.equal(sanitizeReturnTo("/auth/oidc/complete"), null);
  assert.equal(sanitizeReturnTo("/auth/oidc/start"), null);

  const mem = makeMemoryStorage();
  const broken = makeMemoryStorage(true, true);
  assert.equal(saveReturnTo("/providers?tab=1", mem), "/providers?tab=1");
  assert.equal(mem.map.get(RETURN_TO_STORAGE_KEY), "/providers?tab=1");
  assert.equal(consumeReturnTo(mem), "/providers?tab=1");
  assert.equal(consumeReturnTo(mem), null);
  assert.equal(saveReturnTo("//bad", mem), null);
  assert.equal(saveReturnTo("/ok", null), null);
  assert.equal(saveReturnTo("/ok", broken), null);
  assert.equal(consumeReturnTo(null), null);
  assert.equal(consumeReturnTo(broken), null);

  // Manual logout & auto-attempt flags
  assert.equal(isManualLogout(mem), false);
  markManualLogout(mem);
  assert.equal(mem.map.get(MANUAL_LOGOUT_STORAGE_KEY), "1");
  assert.equal(isManualLogout(mem), true);
  clearManualLogout(mem);
  assert.equal(isManualLogout(mem), false);
  markManualLogout(null);
  clearManualLogout(null);
  assert.equal(isManualLogout(null), false);
  markManualLogout(broken);
  clearManualLogout(broken);
  assert.equal(isManualLogout(broken), false);

  assert.equal(hasOidcAutoAttempted(mem), false);
  markOidcAutoAttempted(mem);
  assert.equal(mem.map.get(OIDC_AUTO_ATTEMPTED_KEY), "1");
  assert.equal(hasOidcAutoAttempted(mem), true);
  clearOidcAutoAttempted(mem);
  assert.equal(hasOidcAutoAttempted(mem), false);
  markOidcAutoAttempted(null);
  clearOidcAutoAttempted(null);
  assert.equal(hasOidcAutoAttempted(null), false);
  markOidcAutoAttempted(broken);
  clearOidcAutoAttempted(broken);
  assert.equal(hasOidcAutoAttempted(broken), false);

  // Default global storage branches (undefined, defined, and throwing getters)
  assert.equal(isManualLogout(), false);
  assert.equal(hasOidcAutoAttempted(), false);
  assert.equal(consumeReturnTo(), null);

  const origSessionDesc = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const origLocalDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const origWindowDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
  try {
    // 1. Defined global sessionStorage / localStorage / window / document
    Object.defineProperty(globalThis, "sessionStorage", { value: mem, configurable: true });
    Object.defineProperty(globalThis, "localStorage", { value: mem, configurable: true });
    let docCookie = "";
    Object.defineProperty(globalThis, "window", { value: { location: { search: "" } }, configurable: true });
    Object.defineProperty(globalThis, "document", {
      value: {
        get cookie() { return docCookie; },
        set cookie(v) { docCookie = v; },
      },
      configurable: true,
    });
    assert.equal(saveReturnTo("/workspaces"), "/workspaces");
    assert.equal(consumeReturnTo(), "/workspaces");
    writeStoredLocale("en");
    assert.match(docCookie, /ovpt_lang=en/);
    assert.equal(readStoredLocale("fr"), "en");
    docCookie = "";
    mem.map.set(LOCALE_STORAGE_KEY, "fr");
    assert.equal(readStoredLocale("en"), "fr");
    mem.map.set(LOCALE_STORAGE_KEY, "invalid");
    assert.equal(readStoredLocale("en"), "en");

    // 2. Throwing getters on sessionStorage / localStorage & throwing document.cookie setter
    Object.defineProperty(globalThis, "sessionStorage", {
      get() { throw new Error("blocked"); },
      configurable: true,
    });
    Object.defineProperty(globalThis, "localStorage", {
      get() { throw new Error("blocked"); },
      configurable: true,
    });
    Object.defineProperty(globalThis, "window", { value: { location: {} }, configurable: true });
    Object.defineProperty(globalThis, "document", {
      value: {
        get cookie() { return ""; },
        set cookie(_v) { throw new Error("cookie blocked"); },
      },
      configurable: true,
    });
    assert.equal(consumeReturnTo(), null);
    assert.equal(readStoredLocale("fr"), "fr");
    writeStoredLocale("en");
  } finally {
    if (origSessionDesc) Object.defineProperty(globalThis, "sessionStorage", origSessionDesc);
    else delete globalThis.sessionStorage;
    if (origLocalDesc) Object.defineProperty(globalThis, "localStorage", origLocalDesc);
    else delete globalThis.localStorage;
    if (origWindowDesc) Object.defineProperty(globalThis, "window", origWindowDesc);
    else delete globalThis.window;
    if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
    else delete globalThis.document;
  }

  // Loopback hostname helper
  assert.equal(isLoopbackHostname("localhost"), true);
  assert.equal(isLoopbackHostname("127.0.0.1"), true);
  assert.equal(isLoopbackHostname("::1"), true);
  assert.equal(isLoopbackHostname("[::1]"), true);
  assert.equal(isLoopbackHostname("ai-guard.qa.k8s.home.arpa"), false);

  // UX-46 Locale storage (query > cookie > localStorage > fallback, never hash)
  assert.equal(readStoredLocale("fr", { search: "?lang=en", cookie: "ovpt_lang=fr", storage: mem }), "en");
  assert.equal(readStoredLocale("fr", { search: "lang=fr", cookie: "ovpt_lang=en", storage: mem }), "fr");
  assert.equal(readStoredLocale("fr", { search: "", cookie: "foo=1; ovpt_lang=en", storage: mem }), "en");
  let writtenCookie = "";
  writeStoredLocale("en", { storage: mem, writeCookie: (c) => { writtenCookie = c; } });
  assert.equal(mem.map.get(LOCALE_STORAGE_KEY), "en");
  assert.match(writtenCookie, /ovpt_lang=en/);
  assert.equal(readStoredLocale("fr", { search: "", cookie: "", storage: mem }), "en");
  assert.equal(readStoredLocale("fr", { search: "", cookie: "", storage: broken }), "fr");
  assert.equal(readStoredLocale("fr", { search: "", cookie: "", storage: null }), "fr");
  writeStoredLocale("fr", { storage: broken, writeCookie: () => {} });
  writeStoredLocale("fr", { storage: null });
  assert.equal(readStoredLocale("en"), "en");
});

test("UX-25 nav-model: strict RBAC separation between personal (`user`) and administration (`auditor`/`org-admin`)", () => {
  const personalCtx = {
    id: "ctx-personal",
    mode: "personal",
    tenant_id: "tenant-a",
    operations: catalogue({
      summary_read: ["granted", "own_and_shared", "available"],
      resources_read: ["granted", "own_and_shared", "available"],
      egress_policies_read: ["granted", "own_and_shared", "available"],
      events_read_metadata: ["granted", "own_and_shared", "available"],
    }),
  };
  const personalNav = navDestinations(personalCtx, false);
  assert.deepEqual(personalNav.primary, ["sessions"]);
  assert.deepEqual(personalNav.admin, []);
  assert.equal(defaultViewForContext(personalCtx, false), "sessions");

  const fullAdminCtx = {
    id: "ctx-admin",
    mode: "administration",
    tenant_id: "tenant-a",
    operations: catalogue({
      summary_read: ["granted", "tenant", "available"],
      resources_read: ["granted", "tenant", "available"],
      launch_approve: ["granted", "tenant", "available"],
      egress_policies_read: ["granted", "tenant", "available"],
      events_read_metadata: ["granted", "tenant", "available"],
      brokers_read: ["granted", "tenant", "available"],
      workers_read: ["granted", "tenant", "available"],
      memberships_read: ["granted", "tenant", "available"],
      quota_read: ["granted", "tenant", "available"],
      usage_read: ["granted", "tenant", "available"],
      configuration_read: ["granted", "tenant", "available"],
    }),
  };
  const adminNav = navDestinations(fullAdminCtx, true);
  assert.deepEqual(adminNav.primary, ["overview", "sessions", "approvals", "egress", "journal"]);
  assert.deepEqual(adminNav.admin, ["supervision", "simulator", "providers", "policies", "memberships", "usage", "configuration"]);
  assert.equal(defaultViewForContext(fullAdminCtx, true), "overview");

  const minimalAdminCtx = {
    id: "ctx-min-admin",
    mode: "administration",
    tenant_id: "tenant-a",
    operations: catalogue({}),
  };
  const minNav = navDestinations(minimalAdminCtx, false);
  assert.deepEqual(minNav.primary, ["approvals", "egress"]);
  assert.deepEqual(minNav.admin, ["simulator", "providers", "policies"]);
  assert.equal(defaultViewForContext(null, false), null);
});

test("UX-19/23/26/27 HumanApiClient: readiness, start, sync-skills, launch_path, providers, models, policy, and 502/504 GET retry", async () => {
  const wsId = uuid;
  const nowSec = Math.floor(Date.now() / 1000);
  const receiptObj = { request_id: wsId, audit_event_id: wsId, received_at: new Date().toISOString() };
  const sampleProvider = {
    id: "ovpt-c14-relay",
    display_name: "OVPT Cloud (C14)",
    provider_kind: "aifm_c14_relay",
    endpoint: "https://engine-v1.ovpt-aifm.svc.cluster.local:8447",
    placement_class: "sovereign_c14",
    enabled: true,
    source: "managed_relay",
    secret_status: "configured_in_vault",
    secret_ref: "openbao://secret/ovpt/c14",
    secret_fingerprint: "sha256:1234567890abcdef",
    health: "healthy",
    updated_at: new Date().toISOString(),
    updated_by: "Nicolas",
  };
  const samplePolicy = {
    instance_lifecycle_mode: "persistent",
    default_storage_mib: 512,
    default_idle_sleep_secs: 3600,
    allowed_model_ids: ["*"],
    default_model_id: "astra-6.3",
    aifm_skills_auto_sync: true,
  };
  const sampleWorkspace = {
    schema_version: "aifm.persistent-workspace.v1",
    workspace_id: wsId,
    installation_id: wsId,
    tenant_id: wsId,
    owner_principal_id: "oidc:a:b",
    owner_display_name: "Michel",
    label: "Mon espace Unleash",
    state: "RUNNING",
    generation: 1,
    runtime_kind: "kubernetes",
    image_digest: "sha256:" + "a".repeat(64),
    image_ref: "unleash:1",
    volume_name: "pvc-1",
    workload_name: "pod-1",
    ui_base_path: `/ui-proxy/workspaces/${wsId}`,
    resources: { cpu_millicores: 1000, memory_mib: 1024, storage_gib: 1, storage_mib: 512, pids_limit: 256 },
    idle_sleep_secs: 3600,
    ttl_secs: 86400,
    storage_bytes_used: 12 * 1024 * 1024,
    created_at: nowSec,
    updated_at: nowSec,
    last_active_at: nowSec,
    expires_at: nowSec + 86400,
  };

  let modelsAttempts = 0;
  let forceBadPayload = false;

  const client = new HumanApiClient(
    "bearer-ux30-test-token",
    { onAuthentication() {}, onContextInvalidated() {} },
    async (path, init) => {
      if (path === "/api/v1/human/identity") {
        return Response.json({ ...identity(), contexts: [context("ctx-a", "administration")] });
      }
      if (forceBadPayload) {
        return Response.json({ bad: true });
      }
      if (path === "/api/v1/human/persistent-workspaces") {
        return Response.json({ schema_version: "aifm.persistent-workspace.v1", items: [sampleWorkspace] });
      }
      if (path === `/api/v1/human/persistent-workspaces/${wsId}/readiness`) {
        return Response.json({ state: "RUNNING", ready: true, stage: "ready" });
      }
      if (path === `/api/v1/human/persistent-workspaces/${wsId}/start`) {
        assert.equal(init?.method, "POST");
        return Response.json(sampleWorkspace);
      }
      if (path === `/api/v1/human/persistent-workspaces/${wsId}/sync-skills`) {
        assert.equal(init?.method, "POST");
        return Response.json({
          schema_version: "ovpt.skills-sync.v1",
          workspace_id: wsId,
          status: "queued",
          aifm_skills_url: "https://engine-v1.ovpt-aifm.svc.cluster.local:8447/internal/v1/skills/published",
          synced_at: new Date().toISOString(),
          audit_seq: 42,
          audit_hash: "a".repeat(64),
        });
      }
      if (path === `/api/v1/human/persistent-workspaces/${wsId}/ui-ticket`) {
        return Response.json({
          schema_version: "aifm.persistent-workspace.v1",
          workspace_id: wsId,
          ticket: "single-use-ticket-xyz",
          expires_at: nowSec + 60,
          ui_base_path: `/ui-proxy/workspaces/${wsId}`,
          launch_path: `/ui-proxy/workspaces/${wsId}/_auth/launch`,
          data_workspace_id: wsId,
          data_workspace_slug: "ws-fin",
          ui_origin: "https://w-123.ws.ai-guard.qa.k8s.home.arpa",
        });
      }
      if (path === "/api/v1/human/admin/providers" && init?.method === "GET") {
        return Response.json({
          version: 1,
          tenant_id: "tenant-a",
          can_manage: true,
          evaluated_at: new Date().toISOString(),
          items: [sampleProvider],
          read_receipt: receiptObj,
        });
      }
      if (path === "/api/v1/human/admin/providers" && init?.method === "POST") {
        return Response.json(
          { version: 1, provider: sampleProvider, audit_event_id: wsId, audit_hash: "b".repeat(64) },
          { status: 201 },
        );
      }
      if (path === "/api/v1/human/admin/providers/ovpt-c14-relay" && init?.method === "PATCH") {
        return Response.json({ version: 1, provider: { ...sampleProvider, enabled: false }, audit_event_id: wsId, audit_hash: "c".repeat(64) });
      }
      if (path === "/api/v1/human/admin/models") {
        modelsAttempts += 1;
        if (modelsAttempts === 1) {
          return new Response(JSON.stringify({ error: { code: "identity_unavailable", message: "Bad Gateway", retry_action: "retry" } }), { status: 502 });
        }
        return Response.json({
          version: 1,
          source: "c14_gateway_live",
          fetched_at: new Date().toISOString(),
          default_model_id: "astra-6.3",
          policy_allowed_model_ids: ["*"],
          models: [
            {
              id: "astra-6.3",
              display_name: "Astra 6.3",
              provider: "OVPT Cloud (C14)",
              capabilities: ["text", "streaming", "tools", "reasoning"],
              context_window: 200000,
              status: "active",
              allowed_by_policy: true,
              is_default: true,
            },
          ],
          read_receipt: receiptObj,
        });
      }
      if (path === "/api/v1/human/admin/workspace-policy" && init?.method === "GET") {
        return Response.json({
          version: 1,
          tenant_id: "tenant-a",
          can_manage: true,
          policy: samplePolicy,
          updated_at: new Date().toISOString(),
          updated_by: "Nicolas",
          read_receipt: receiptObj,
        });
      }
      if (path === "/api/v1/human/admin/workspace-policy" && init?.method === "PUT") {
        return Response.json({
          version: 1,
          tenant_id: "tenant-a",
          policy: samplePolicy,
          updated_at: new Date().toISOString(),
          updated_by: "Nicolas",
          audit_event_id: wsId,
          audit_hash: "d".repeat(64),
        });
      }
      return new Response(JSON.stringify({ error: { code: "not_found", message: "Not found", retry_action: "none" } }), { status: 404 });
    },
  );

  try {
    await client.identity();
    client.selectContext("ctx-a");

    const wsList = await client.listPersistentWorkspaces();
    assert.equal(wsList[0]?.storage_mib, 512);
    assert.equal(wsList[0]?.resources.storage_mib, 512);

    const ready = await client.persistentWorkspaceReadiness(wsId);
    assert.equal(ready.ready, true);
    assert.equal(ready.stage, "ready");

    const started = await client.startPersistentWorkspace(wsId);
    assert.equal(started.workspace_id, wsId);

    const synced = await client.syncPersistentWorkspaceSkills(wsId);
    assert.equal(synced.status, "queued");
    assert.equal(synced.audit_seq, 42);

    const ticket = await client.issuePersistentWorkspaceUiTicket(wsId);
    assert.equal(ticket.launch_path, `/ui-proxy/workspaces/${wsId}/_auth/launch`);
    assert.equal(ticket.data_workspace_id, wsId);
    assert.equal(ticket.data_workspace_slug, "ws-fin");

    const provs = await client.enterpriseProviders();
    assert.equal(provs.can_manage, true);
    assert.equal(provs.items[0]?.id, "ovpt-c14-relay");

    const created = await client.createEnterpriseProvider({
      id: "ovpt-c14-relay",
      display_name: "OVPT Cloud",
      provider_kind: "aifm_c14_relay",
      endpoint: "https://engine-v1.ovpt-aifm.svc.cluster.local:8447",
    });
    assert.equal(created.provider.id, "ovpt-c14-relay");

    const patched = await client.patchEnterpriseProvider("ovpt-c14-relay", { enabled: false });
    assert.equal(patched.provider.enabled, false);

    // 502 retry succeeds on 2nd attempt (UX-19)
    const models = await client.enterpriseModels();
    assert.equal(modelsAttempts, 2);
    assert.equal(models.models[0]?.display_name, "Astra 6.3");

    const pol = await client.enterpriseWorkspacePolicy();
    assert.equal(pol.policy.default_storage_mib, 512);

    const updatedPol = await client.updateEnterpriseWorkspacePolicy(samplePolicy);
    assert.equal(updatedPol.policy.default_model_id, "astra-6.3");

    // Validation & contract error branches
    await assert.rejects(() => client.persistentWorkspaceReadiness("not-a-uuid"), HumanContractError);
    await assert.rejects(() => client.startPersistentWorkspace("not-a-uuid"), HumanContractError);
    await assert.rejects(() => client.syncPersistentWorkspaceSkills("not-a-uuid"), HumanContractError);
    await assert.rejects(() => client.createEnterpriseProvider({ id: "../bad", display_name: "x", provider_kind: "a", endpoint: "x" }), HumanContractError);
    await assert.rejects(() => client.patchEnterpriseProvider("../bad", { enabled: true }), HumanContractError);

    forceBadPayload = true;
    await assert.rejects(() => client.persistentWorkspaceReadiness(wsId), HumanContractError);
    await assert.rejects(() => client.syncPersistentWorkspaceSkills(wsId), HumanContractError);
    await assert.rejects(() => client.enterpriseProviders(), HumanContractError);
    await assert.rejects(() => client.createEnterpriseProvider({ id: "ok-1", display_name: "x", provider_kind: "a", endpoint: "x" }), HumanContractError);
    await assert.rejects(() => client.patchEnterpriseProvider("ok-1", { enabled: true }), HumanContractError);
    await assert.rejects(() => client.enterpriseModels(), HumanContractError);
    await assert.rejects(() => client.enterpriseWorkspacePolicy(), HumanContractError);
    await assert.rejects(() => client.updateEnterpriseWorkspacePolicy(samplePolicy), HumanContractError);
  } finally {
    client.close();
  }
});

test("UX-26/27 HumanApiClient parser contract edge cases (bad provider/model/policy/receipt & optional ticket fields)", async () => {
  const wsId = uuid;
  const nowSec = Math.floor(Date.now() / 1000);
  const receiptObj = { request_id: wsId, audit_event_id: wsId, received_at: new Date().toISOString() };
  let scenario = "minimal_ticket";

  const client = new HumanApiClient(
    "bearer-ux30-edge-token",
    { onAuthentication() {}, onContextInvalidated() {} },
    async (path) => {
      if (path === "/api/v1/human/identity") {
        return Response.json({ ...identity(), contexts: [context("ctx-a", "administration")] });
      }
      if (path === `/api/v1/human/persistent-workspaces/${wsId}/ui-ticket`) {
        return Response.json({
          schema_version: "aifm.persistent-workspace.v1",
          workspace_id: wsId,
          ticket: "t-min",
          expires_at: nowSec + 60,
          ui_base_path: `/ui-proxy/workspaces/${wsId}`,
          ui_origin: "https://w-min.ws.ai-guard.qa.k8s.home.arpa",
        });
      }
      if (path === "/api/v1/human/admin/providers") {
        if (scenario === "bad_provider_item") {
          return Response.json({
            version: 1,
            tenant_id: "tenant-a",
            can_manage: false,
            evaluated_at: new Date().toISOString(),
            items: [{ id: 123 }],
            read_receipt: receiptObj,
          });
        }
        return Response.json({
          version: 1,
          tenant_id: "tenant-a",
          can_manage: false,
          evaluated_at: new Date().toISOString(),
          items: [],
          read_receipt: { bad: true },
        });
      }
      if (path === "/api/v1/human/admin/models") {
        return Response.json({
          version: 1,
          source: "c14",
          fetched_at: new Date().toISOString(),
          default_model_id: "astra-6.3",
          policy_allowed_model_ids: ["*"],
          models: [{ id: "bad-model" }],
          read_receipt: receiptObj,
        });
      }
      if (path === "/api/v1/human/admin/workspace-policy") {
        if (scenario === "ephemeral_ok") {
          return Response.json({
            version: 1,
            tenant_id: "tenant-a",
            can_manage: false,
            policy: {
              instance_lifecycle_mode: "ephemeral",
              default_storage_mib: 256,
              default_idle_sleep_secs: 900,
              allowed_model_ids: ["astra-6.3"],
              default_model_id: "astra-6.3",
              aifm_skills_auto_sync: false,
            },
            updated_at: new Date().toISOString(),
            read_receipt: receiptObj,
          });
        }
        return Response.json({
          version: 1,
          tenant_id: "tenant-a",
          can_manage: false,
          policy: { instance_lifecycle_mode: "invalid" },
          updated_at: new Date().toISOString(),
          read_receipt: receiptObj,
        });
      }
      return new Response("Not found", { status: 404 });
    },
  );

  try {
    await client.identity();
    client.selectContext("ctx-a");

    const minTicket = await client.issuePersistentWorkspaceUiTicket(wsId);
    assert.equal(minTicket.launch_path, undefined);
    assert.equal(minTicket.data_workspace_id, undefined);

    scenario = "bad_provider_item";
    await assert.rejects(() => client.enterpriseProviders(), HumanContractError);
    scenario = "bad_receipt";
    await assert.rejects(() => client.enterpriseProviders(), HumanContractError);
    await assert.rejects(() => client.enterpriseModels(), HumanContractError);

    scenario = "ephemeral_ok";
    const ephPol = await client.enterpriseWorkspacePolicy();
    assert.equal(ephPol.policy.instance_lifecycle_mode, "ephemeral");
    assert.equal(ephPol.updated_by, undefined);

    scenario = "bad_policy";
    await assert.rejects(() => client.enterpriseWorkspacePolicy(), HumanContractError);
  } finally {
    client.close();
  }
});

test("UX-19: HumanApiClient retries 504 GET up to 2 times then surfaces HumanApiError", async () => {
  let calls = 0;
  const client = new HumanApiClient(
    "bearer-ux19-token",
    { onAuthentication() {}, onContextInvalidated() {} },
    async (path) => {
      if (path === "/api/v1/human/identity") {
        return Response.json({ ...identity(), contexts: [context("ctx-a", "administration")] });
      }
      calls += 1;
      return new Response("Gateway Timeout", { status: 504 });
    },
  );
  try {
    await client.identity();
    client.selectContext("ctx-a");
    await assert.rejects(
      () => client.enterpriseProviders(),
      (err) => err instanceof HumanApiError && err.status === 504,
    );
    assert.equal(calls, 3, "initial attempt + 2 transient 504 retries");
  } finally {
    client.close();
  }
});

test("AUI-3562 & AUI-3563: HumanApiClient propagates server-authoritative can_sync_skills and can_start on workspace-policy and persistent-workspaces", async () => {
  const receiptObj = {
    request_id: uuid,
    audit_event_id: uuid,
    received_at: new Date().toISOString(),
  };
  let flagMode = "allow";
  const client = new HumanApiClient(
    "bearer-aui3562-token",
    { onAuthentication() {}, onContextInvalidated() {} },
    async (path) => {
      if (path === "/api/v1/human/identity") {
        return Response.json({ ...identity(), contexts: [context("ctx-a", "administration")] });
      }
      if (path === "/api/v1/human/admin/workspace-policy") {
        return Response.json({
          version: 1,
          tenant_id: "tenant-a",
          can_manage: false,
          can_sync_skills: flagMode === "allow",
          is_default: true,
          policy: {
            instance_lifecycle_mode: "persistent",
            default_storage_mib: 512,
            default_idle_sleep_secs: 3600,
            allowed_model_ids: ["astra-6.3"],
            default_model_id: "astra-6.3",
            aifm_skills_auto_sync: true,
          },
          updated_at: new Date().toISOString(),
          read_receipt: receiptObj,
        });
      }
      if (path === "/api/v1/human/persistent-workspaces") {
        return Response.json({
          schema_version: "aifm.persistent-workspace.v1",
          items: [],
          can_sync_skills: flagMode === "allow",
          can_start: flagMode === "allow",
        });
      }
      return new Response("Not found", { status: 404 });
    },
  );
  try {
    await client.identity();
    client.selectContext("ctx-a");

    const allowPolicy = await client.enterpriseWorkspacePolicy();
    assert.equal(allowPolicy.can_sync_skills, true);
    assert.equal(allowPolicy.is_default, true);
    const allowList = await client.listPersistentWorkspaces();
    assert.equal(Array.isArray(allowList), true);
    assert.equal(allowList.can_sync_skills, true);
    assert.equal(allowList.can_start, true);

    flagMode = "deny";
    const denyPolicy = await client.enterpriseWorkspacePolicy();
    assert.equal(denyPolicy.can_sync_skills, false);
    const denyList = await client.listPersistentWorkspaces();
    assert.equal(denyList.can_sync_skills, false);
    assert.equal(denyList.can_start, false);
  } finally {
    client.close();
  }
});
