// M321 Phase 1 — Permanent Blocking Tests for AI-Guard Levers
// Covers LEV-02, LEV-04, LEV-09, LEV-12, LEV-16, LEV-18, LEV-21 + security & i18n invariants.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  OVPT_ALLOWED_ACTIONS,
  OVPT_ALLOWED_APP_IDS,
  OVPT_ALLOWED_REASONS,
  buildReturnUrlWithResolution,
  buildSuiteDeepLink,
  parseSuiteInboundContext,
  resolveOvptSuiteContext,
  validateSuiteReturnUrl,
} from "../src/components/suite/ovptSuiteContext.ts";
import {
  ADMIN_ROLE_PROFILE_PRESETS,
  M321_URLS,
  PROVIDER_TEMPLATE_PRESETS,
  SIMULATOR_SCENARIO_PRESETS,
  isMfaStepUpRequiredError,
  slugifyWorkspaceName,
} from "../src/m321-suite-model.ts";
import { HumanApiClient, HumanApiError } from "../src/human-api.ts";
import { identity as makeHumanIdentity } from "./human-fixtures.mjs";
import { loadI18nMessages } from "./i18n-test-helper.mjs";
import { collect, shallowView, textOf } from "./r2-view-harness.mjs";

const FRONT_ROOT = new URL("../", import.meta.url);
const readSrc = (rel) => readFileSync(new URL(rel, FRONT_ROOT), "utf8");

function allNodesWithFooters(nodes) {
  const out = [...nodes];
  for (const n of nodes) {
    if (n?.footer) {
      collect(n.footer, out);
    }
  }
  return out;
}

function makeDemoSuiteCtx(currentApp = "ai-guard") {
  return resolveOvptSuiteContext({
    currentApp,
    location: {
      protocol: "https:",
      hostname: "ai-guard.demo.ovpt.ai",
      port: "",
    },
  });
}

function makeAirgapSuiteCtx() {
  return resolveOvptSuiteContext({
    currentApp: "ai-guard",
    location: {
      protocol: "https:",
      hostname: "ai-guard.airgap.demo.ovpt.ai",
      port: "",
    },
  });
}

// ---------------------------------------------------------------------------
// 1. LEV-16 / LEV-09 — ovptSuiteContext anti-open-redirect, Airgap & Demo isolation
// ---------------------------------------------------------------------------

test("M321 LEV-16: validateSuiteReturnUrl blocks open-redirects, cross-lane, javascript:, and Ops Console on demo", () => {
  const demoCtx = makeDemoSuiteCtx();
  assert.equal(demoCtx.apps.some((a) => a.id === "ops-console"), false, "Ops Console must be excluded on *.demo.*");

  // Valid same-lane Unleash return URL
  const valid = validateSuiteReturnUrl(
    "https://unleash.demo.ovpt.ai/atelier/ws-1?chat=42",
    demoCtx,
    "unleash",
  );
  assert.equal(valid, "https://unleash.demo.ovpt.ai/atelier/ws-1?chat=42");

  // Reject attacker origin, javascript:, data:, protocol-relative, cross-lane, and Ops Console on demo
  for (const bad of [
    "https://evil.example.com/steal",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "//evil.example.com/x",
    "https://unleash.qa.k8s.home.arpa/atelier",
    "https://console.demo.ovpt.ai/admin",
    "https://ops.demo.ovpt.ai/admin",
    "http://unleash.demo.ovpt.ai/downgrade",
  ]) {
    assert.equal(
      validateSuiteReturnUrl(bad, demoCtx, null),
      null,
      `Must reject unsafe return URL without fallback: ${bad}`,
    );
    assert.equal(
      validateSuiteReturnUrl(bad, demoCtx, "unleash"),
      "https://unleash.demo.ovpt.ai",
      `Must fall back strictly to trusted app home (never unsafe URL): ${bad}`,
    );
  }

  // Airgap isolation: never accepts external cloud demo peer from airgap lane
  const airgapCtx = makeAirgapSuiteCtx();
  assert.equal(
    validateSuiteReturnUrl("https://unleash.demo.ovpt.ai/atelier", airgapCtx, null),
    null,
    "Airgap must reject non-airgap peer origin",
  );
  assert.equal(
    validateSuiteReturnUrl("https://unleash.cloud.demo.ovpt.ai/atelier", airgapCtx, null),
    null,
    "Airgap must reject cloud peer origin",
  );
  assert.equal(
    validateSuiteReturnUrl("https://unleash.airgap.demo.ovpt.ai/atelier", airgapCtx, null),
    "https://unleash.airgap.demo.ovpt.ai/atelier",
    "Airgap allows strictly same-lane airgap peer",
  );

  // W-02/W-07: Addendum §9.3 enums, userinfo rejection in overrides, Pattern B standalone Ops Console exclusion
  for (const act of ["provision", "revoke", "handoff", "import"]) {
    assert.ok(OVPT_ALLOWED_ACTIONS.includes(act), `OVPT_ALLOWED_ACTIONS must include ${act}`);
  }
  assert.ok(OVPT_ALLOWED_REASONS.includes("policy"), "OVPT_ALLOWED_REASONS must include policy");

  const withCredOverride = resolveOvptSuiteContext({
    currentApp: "ai-guard",
    location: { protocol: "https:", hostname: "localhost", port: "3000" },
    overrides: { unleash: "https://user:pass@unleash.demo.ovpt.ai" },
  });
  assert.equal(withCredOverride.byId.unleash, undefined, "sanitizeOverrideUrl must reject userinfo credentials");

  const standalonePatternB = resolveOvptSuiteContext({
    currentApp: "dam",
    location: { protocol: "https:", hostname: "dam-standalone.dev.k8s.home.arpa", port: "" },
  });
  assert.equal(standalonePatternB.lane, "standalone");
  assert.equal(
    standalonePatternB.apps.some((a) => a.id === "ops-console"),
    false,
    "Pattern B standalone lane must exclude ops-console",
  );
});

test("M321 LEV-09/LEV-16: buildSuiteDeepLink, buildReturnUrlWithResolution, and parseSuiteInboundContext sanitize all 7 Unleash flows", () => {
  const demoCtx = makeDemoSuiteCtx();
  assert.ok(OVPT_ALLOWED_APP_IDS.has("unleash"));

  const built = buildSuiteDeepLink(demoCtx, "unleash", "/atelier", {
    from: "ai-guard",
    ws: "ws-finance",
    action: "model",
    reason: "quota",
    return: "https://ai-guard.demo.ovpt.ai/workspaces",
  });
  assert.ok(built && built.startsWith("https://unleash.demo.ovpt.ai/atelier?"));
  const parsedBuilt = new URL(built);
  assert.equal(parsedBuilt.searchParams.get("from"), "ai-guard");
  assert.equal(parsedBuilt.searchParams.get("ws"), "ws-finance");
  assert.equal(parsedBuilt.searchParams.get("action"), "model");
  assert.equal(parsedBuilt.searchParams.get("reason"), "quota");

  // Unknown actions/reasons dropped, forged return URL dropped
  const sanitized = buildSuiteDeepLink(demoCtx, "unleash", "/", {
    from: "ai-guard",
    action: "arbitrary_evil_action",
    reason: "arbitrary_reason",
    return: "https://evil.example.com/",
  });
  const parsedSanitized = new URL(sanitized);
  assert.equal(parsedSanitized.searchParams.get("action"), null);
  assert.equal(parsedSanitized.searchParams.get("reason"), null);
  assert.equal(parsedSanitized.searchParams.get("return"), null);

  // Resolution enrichment appends aiguard_resolved + aiguard_ref safely
  const resolved = buildReturnUrlWithResolution(
    "https://unleash.demo.ovpt.ai/chat?ws=alpha",
    demoCtx,
    { reason: "egress_allowed", ref: "ev-123" },
  );
  assert.ok(resolved);
  const resUrl = new URL(resolved);
  assert.equal(resUrl.searchParams.get("ws"), "alpha");
  assert.equal(resUrl.searchParams.get("aiguard_resolved"), "egress_allowed");
  assert.equal(resUrl.searchParams.get("aiguard_ref"), "ev-123");
  assert.equal(
    buildReturnUrlWithResolution("https://evil.example.com/", demoCtx, { reason: "egress_allowed" }),
    null,
  );

  // Parse inbound Unleash deep-link contracts
  const inboundEgress = parseSuiteInboundContext(
    "?from=unleash&domain=api.openai.com&ws=ws-1&return=" +
      encodeURIComponent("https://unleash.demo.ovpt.ai/atelier/ws-1"),
    demoCtx,
  );
  assert.equal(inboundEgress.from, "unleash");
  assert.equal(inboundEgress.domain, "api.openai.com");
  assert.equal(inboundEgress.ws, "ws-1");
  assert.equal(inboundEgress.returnUrl, "https://unleash.demo.ovpt.ai/atelier/ws-1");

  const inboundKill = parseSuiteInboundContext(
    "?from=unleash&action=kill&inspect=ws-kill-99&return=" +
      encodeURIComponent("https://evil.example.com/phish"),
    demoCtx,
  );
  assert.equal(inboundKill.action, "kill");
  assert.equal(inboundKill.inspect, "ws-kill-99");
  assert.equal(
    inboundKill.returnUrl,
    "https://unleash.demo.ovpt.ai",
    "Malicious return param must fall back to trusted from-app origin, never evil.example.com",
  );
  assert.ok(!String(inboundKill.returnUrl).includes("evil.example.com"));
});

// ---------------------------------------------------------------------------
// 2. LEV-04 / CROSS-L04 — OvptAppSwitcher aggregated badge & Suite Inbox link
// ---------------------------------------------------------------------------

test("M321 LEV-04: OvptAppSwitcher shows aggregated pending badge, per-app counts, and triggers Suite Inbox", (t) => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = {
    location: { protocol: "https:", hostname: "ai-guard.demo.ovpt.ai", port: "" },
  };
  globalThis.document = {
    addEventListener() {},
    removeEventListener() {},
  };

  const { fr } = loadI18nMessages();
  const translate = (k, params) => {
    let s = fr[k] ?? k;
    if (params) {
      for (const [pk, pv] of Object.entries(params)) {
        s = s.replaceAll(`{{${pk}}}`, String(pv));
      }
    }
    return s;
  };
  let inboxOpened = 0;
  const ui = shallowView(
    "components/suite/OvptAppSwitcher",
    "OvptAppSwitcher",
    {
      currentApp: "ai-guard",
      t: translate,
      pendingTotal: 7,
      pendingByApp: { "ai-guard": 4, hector: 2, unleash: 1 },
      onOpenSuiteInbox: () => {
        inboxOpened += 1;
      },
    },
    "fr",
  );
  t.after(() => {
    ui.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  });
  let nodes = ui.render();
  const badge = nodes.find((n) => n["data-testid"] === "ovpt-app-switcher-pending-badge");
  assert.ok(badge, "Aggregated pending badge must render when pendingTotal > 0");
  assert.equal(textOf([badge]), "7");

  const trigger = nodes.find((n) => n["data-testid"] === "ovpt-app-switcher-trigger");
  assert.ok(trigger);
  trigger.onClick();
  nodes = ui.render();

  const inboxBtn = nodes.find((n) => n["data-testid"] === "ovpt-suite-open-inbox-btn");
  assert.ok(inboxBtn, "Suite Inbox CTA must appear inside open switcher popover");
  inboxBtn.onClick();
  assert.equal(inboxOpened, 1);
});

// ---------------------------------------------------------------------------
// 3. LEV-09 — SuiteReturnBanner renders return link & resolution feedback
// ---------------------------------------------------------------------------

test("M321 LEV-09: SuiteReturnBanner renders Unleash return CTA with resolved ref", (t) => {
  const prevWin = globalThis.window;
  globalThis.window = {
    location: { protocol: "https:", hostname: "ai-guard.demo.ovpt.ai", port: "" },
  };
  t.after(() => {
    globalThis.window = prevWin;
  });

  const ui = shallowView(
    "components/SuiteReturnBanner",
    "SuiteReturnBanner",
    {
      inbound: {
        from: "unleash",
        returnUrl: "https://unleash.demo.ovpt.ai/atelier/ws-1",
        ws: "ws-1",
        domain: "api.mistral.ai",
        q: null,
        doc: null,
        action: null,
        reason: null,
        inspect: null,
        tab: null,
        aiguardResolved: null,
        aiguardRef: null,
      },
      resolution: { reason: "egress_allowed", ref: "ev-99" },
      onDismiss() {},
    },
    "fr",
  );
  t.after(() => ui.close());
  const nodes = ui.render();
  const banner = nodes.find((n) => n["data-testid"] === "m321-suite-return-banner");
  assert.ok(banner, "SuiteReturnBanner must render for inbound Unleash context");
  const returnLink = nodes.find((n) => n["data-testid"] === "m321-suite-return-cta");
  assert.ok(returnLink, "Return CTA link must render");
  assert.ok(
    String(returnLink.href).includes("aiguard_resolved=egress_allowed") &&
      String(returnLink.href).includes("aiguard_ref=ev-99"),
    `Expected resolution query params on return href, got: ${returnLink.href}`,
  );
});

// ---------------------------------------------------------------------------
// 4. LEV-21 — OnboardingGuide stays accessible on desktop until 3/3 completion
// ---------------------------------------------------------------------------

test("M321 LEV-21: OnboardingGuide stays accessible until 3/3 full completion", (t) => {
  // 1/3 completed -> MUST remain visible on desktop (`md:grid`)
  const partial = shallowView(
    "components/OnboardingGuide",
    "OnboardingGuide",
    {
      versionsMatched: true,
      egressPolicyStatus: "none",
      canManageEgress: true,
      hasSimulatedAction: false,
      onOpenHealth() {},
      onOpenEgressWizard() {},
      onOpenSimulator() {},
      onOpenSessions() {},
      onDismiss() {},
    },
    "fr",
  );
  t.after(() => partial.close());
  const partialNodes = partial.render();
  const partialGrid = partialNodes.find((n) => n["data-testid"] === "onboarding-steps-grid");
  assert.ok(String(partialGrid.className).includes("md:grid"), "At 1/3, OnboardingGuide must stay visible on desktop");

  // 3/3 completed -> auto-collapses cleanly even on desktop
  const complete = shallowView(
    "components/OnboardingGuide",
    "OnboardingGuide",
    {
      versionsMatched: true,
      egressPolicyStatus: "configured",
      canManageEgress: true,
      hasSimulatedAction: true,
      onOpenHealth() {},
      onOpenEgressWizard() {},
      onOpenSimulator() {},
      onOpenSessions() {},
      onDismiss() {},
    },
    "fr",
  );
  t.after(() => complete.close());
  const completeNodes = complete.render();
  const completeToggle = completeNodes.find((n) => n["data-testid"] === "onboarding-mobile-toggle");
  const completeGrid = completeNodes.find((n) => n["data-testid"] === "onboarding-steps-grid");
  assert.equal(completeToggle["aria-expanded"], false, "At 3/3, OnboardingGuide auto-collapses");
  assert.ok(
    String(completeGrid.className).includes("hidden") && !String(completeGrid.className).includes("md:grid"),
    "Grid collapses even on desktop once 3/3 completed",
  );
});

// ---------------------------------------------------------------------------
// 5. LEV-21 — EmergencyContainDrawer enforces MFA Step-Up 428 -> 200 retry flow
// ---------------------------------------------------------------------------

test("M321 LEV-21: EmergencyContainDrawer handles HTTP 428 MFA step-up challenge and retries with step-up token", async (t) => {
  const containCalls = [];
  let stepUpCalls = 0;
  let containedReceipt = null;
  const mockApi = {
    emergencyContain: async (payload, stepUpToken) => {
      containCalls.push({ payload, stepUpToken });
      if (!stepUpToken) {
        throw new HumanApiError(428, "mfa_step_up_required", "MFA step-up required");
      }
      return {
        version: 1,
        containment_id: "cont-001",
        target_kind: payload.target_kind,
        target_id: payload.target_id,
        kill_switch_active: true,
        workspace_cut: true,
        sessions_cut: true,
        egress_revoked: true,
        revoked_permit_count: 3,
        revoked_session_count: 2,
        contained_at: "2026-12-30T17:00:00Z",
        correlation_id: "corr-001",
        audit_event_id: "ev-contain-1",
        audit_hash: "a".repeat(64),
      };
    },
    mfaStepUp: async (payload) => {
      stepUpCalls += 1;
      assert.equal(payload.confirm_credential, "654321");
      assert.equal(payload.operation, "emergency_contain");
      return {
        version: 1,
        step_up_token: "stepup-tok-xyz",
        method: "totp",
        verified_at: "2026-12-30T17:00:00Z",
        expires_at: "2026-12-30T17:05:00Z",
        expires_in_secs: 300,
        audit_event_id: "ev-mfa-1",
        audit_hash: "b".repeat(64),
      };
    },
  };

  const ui = shallowView(
    "components/EmergencyContainDrawer",
    "EmergencyContainDrawer",
    {
      open: true,
      onClose() {},
      api: mockApi,
      initialTargetKind: "workspace",
      initialTargetId: "ws-incident-42",
      onContained: (r) => {
        containedReceipt = r;
      },
    },
    "fr",
  );
  t.after(() => ui.close());
  let nodes = allNodesWithFooters(ui.render());

  const reasonInput = nodes.find((n) => n["data-testid"] === "m321-emergency-reason");
  assert.ok(reasonInput);
  reasonInput.onChange({ target: { value: "Suspected data exfiltration INC-42" } });
  nodes = allNodesWithFooters(ui.render());

  const submitBtn = nodes.find((n) => n["data-testid"] === "m321-emergency-contain-submit");
  assert.ok(submitBtn && !submitBtn.disabled);
  await submitBtn.onClick();
  nodes = allNodesWithFooters(await ui.settle());

  // Must surface HTTP 428 MFA Step-Up box
  assert.equal(containCalls.length, 1);
  assert.equal(containCalls[0].stepUpToken, undefined);
  const mfaBox = nodes.find((n) => n["data-testid"] === "m321-emergency-mfa-box");
  assert.ok(mfaBox, "HTTP 428 must show MFA step-up verification box");

  const mfaInput = nodes.find((n) => n["data-testid"] === "m321-emergency-mfa-input");
  mfaInput.onChange({ target: { value: "654321" } });
  nodes = allNodesWithFooters(ui.render());

  const verifyBtn = nodes.find((n) => n["data-testid"] === "m321-emergency-mfa-submit");
  await verifyBtn.onClick();
  nodes = allNodesWithFooters(await ui.settle());

  assert.equal(stepUpCalls, 1);
  assert.equal(containCalls.length, 2);
  assert.equal(containCalls[1].stepUpToken, "stepup-tok-xyz");
  assert.ok(containedReceipt && containedReceipt.containment_id === "cont-001");
  assert.ok(nodes.find((n) => n["data-testid"] === "m321-emergency-contain-receipt"));
});

// ---------------------------------------------------------------------------
// 6. LEV-18 — SuiteEmergencyRevokeModal confirm_subject guard + MFA 428 -> 200
// ---------------------------------------------------------------------------

test("M321 LEV-18: SuiteEmergencyRevokeModal blocks mismatched confirm_subject and executes MFA 428 -> 200", async (t) => {
  const revokeCalls = [];
  const mockApi = {
    suiteEmergencyRevoke: async (payload, stepUpToken) => {
      revokeCalls.push({ payload, stepUpToken });
      if (!stepUpToken) {
        throw new HumanApiError(428, "mfa_step_up_required", "MFA step-up required");
      }
      return {
        version: 1,
        revocation_receipt_id: "rev-001",
        target_subject: payload.target_subject,
        actor_sub: "admin-1",
        correlation_id: "corr-rev-1",
        audited_at: "2026-12-30T17:01:00Z",
        audit_event_id: "ev-rev-1",
        audit_hash: "c".repeat(64),
        results: [{ app: "ai-guard", status: "revoked", detail: "Sessions & grants revoked" }],
      };
    },
    mfaStepUp: async () => ({
      version: 1,
      step_up_token: "stepup-rev-tok",
      method: "totp",
      verified_at: "2026-12-30T17:01:00Z",
      expires_at: "2026-12-30T17:06:00Z",
      expires_in_secs: 300,
      audit_event_id: "ev-mfa-2",
      audit_hash: "d".repeat(64),
    }),
  };

  const ui = shallowView(
    "components/SuiteEmergencyRevokeModal",
    "SuiteEmergencyRevokeModal",
    {
      open: true,
      onClose() {},
      api: mockApi,
      initialSubject: "compromised@ovpt.ai",
    },
    "fr",
  );
  t.after(() => ui.close());
  let nodes = allNodesWithFooters(ui.render());

  const reasonEl = nodes.find((n) => n["data-testid"] === "m321-revoke-reason");
  const confirmEl = nodes.find((n) => n["data-testid"] === "m321-revoke-confirm");
  reasonEl.onChange({ target: { value: "Immediate offboarding SEC-99" } });
  confirmEl.onChange({ target: { value: "wrong@ovpt.ai" } });
  nodes = allNodesWithFooters(ui.render());

  let submitBtn = nodes.find((n) => n["data-testid"] === "m321-revoke-submit");
  assert.equal(submitBtn.disabled, true, "Submit MUST stay disabled when confirm_subject mismatches");

  confirmEl.onChange({ target: { value: "compromised@ovpt.ai" } });
  nodes = allNodesWithFooters(ui.render());
  submitBtn = nodes.find((n) => n["data-testid"] === "m321-revoke-submit");
  assert.equal(submitBtn.disabled, false);

  await submitBtn.onClick();
  nodes = allNodesWithFooters(await ui.settle());
  assert.ok(nodes.find((n) => n["data-testid"] === "m321-revoke-mfa-box"), "428 triggers MFA step-up UI");

  const mfaInput = nodes.find((n) => n["data-testid"] === "m321-revoke-mfa-input");
  mfaInput.onChange({ target: { value: "999888" } });
  nodes = allNodesWithFooters(ui.render());
  const verifyBtn = nodes.find((n) => n["data-testid"] === "m321-revoke-mfa-submit");
  await verifyBtn.onClick();
  nodes = allNodesWithFooters(await ui.settle());

  assert.equal(revokeCalls.length, 2);
  assert.equal(revokeCalls[1].stepUpToken, "stepup-rev-tok");
  assert.ok(nodes.find((n) => n["data-testid"] === "m321-revoke-receipt"));
});

// ---------------------------------------------------------------------------
// 7. LEV-18 & LEV-21 — SuiteProvisionWizardModal & PersonalBlocksPanel
// ---------------------------------------------------------------------------

test("M321 LEV-18: SuiteProvisionWizardModal auto-slugifies and submits idempotent request", async (t) => {
  assert.equal(slugifyWorkspaceName("Équipe Risque & Crédit 2026!"), "equipe-risque-credit-2026");

  let receivedPayload = null;
  const mockApi = {
    suiteProvisionWorkspace: async (payload) => {
      receivedPayload = payload;
      return {
        version: 1,
        receipt_id: "prov-001",
        idempotency_key: payload.idempotency_key,
        slug: payload.slug,
        display_name: payload.display_name,
        idp_group: payload.idp_group,
        security_profile: payload.security_profile,
        replayed: false,
        audited_at: "2026-12-30T17:02:00Z",
        audit_event_id: "ev-prov-1",
        audit_hash: "e".repeat(64),
        results: payload.apps.map((app) => ({ app, status: "provisioned", resource_id: `${app}-ws-1` })),
      };
    },
  };

  const ui = shallowView(
    "components/SuiteProvisionWizardModal",
    "SuiteProvisionWizardModal",
    { open: true, onClose() {}, api: mockApi },
    "fr",
  );
  t.after(() => ui.close());
  let nodes = allNodesWithFooters(ui.render());

  const nameInput = nodes.find((n) => n["data-testid"] === "m321-provision-name");
  nameInput.onChange({ target: { value: "Équipe Finance" } });
  nodes = allNodesWithFooters(ui.render());

  const submitBtn = nodes.find((n) => n["data-testid"] === "m321-suite-provision-submit");
  await submitBtn.onClick();
  nodes = allNodesWithFooters(await ui.settle());

  assert.ok(receivedPayload);
  assert.equal(receivedPayload.slug, "equipe-finance");
  assert.equal(receivedPayload.idp_group, "/ovpt/ws/equipe-finance/member");
  assert.ok(receivedPayload.idempotency_key.length >= 8);
  assert.ok(nodes.find((n) => n["data-testid"] === "m321-suite-provision-receipt"));
});

test("M321 LEV-21: PersonalBlocksPanel loads strictly personal items and creates 1-click egress unlock request", async (t) => {
  const createdRequests = [];
  const mockApi = {
    meRequestsAndBlocks: async () => ({
      version: 1,
      principal_sub: "michel@ovpt.ai",
      tenant_id: "entreprise-a",
      blocks: [
        {
          id: "blk-1",
          kind: "egress_denied",
          destination: "api.github.com:443",
          host: "api.github.com",
          port: 443,
          protocol: "https",
          observed_at: "2026-12-30T16:50:00Z",
          reason_code: "egress_denied",
          can_request_open: true,
        },
      ],
      requests: [],
      summary: {
        blocked_count: 1,
        pending_requests_count: 0,
        resolved_count: 0,
      },
      generated_at: "2026-12-30T17:00:00Z",
    }),
    createPersonalEgressRequest: async (payload) => {
      createdRequests.push(payload);
      return {
        version: 1,
        request_id: "req-me-1",
        status: "pending_review",
        host: payload.host,
        port: payload.port ?? 443,
        protocol: payload.protocol ?? "https",
        created_at: "2026-12-30T17:03:00Z",
        audit_event_id: "ev-me-1",
        audit_hash: "f".repeat(64),
      };
    },
  };

  const ui = shallowView(
    "components/PersonalBlocksPanel",
    "PersonalBlocksPanel",
    { api: mockApi, refreshSignal: 0 },
    "fr",
  );
  t.after(() => ui.close());
  ui.render();
  let nodes = await ui.settle();

  const unlockBtn = nodes.find((n) => n["data-testid"] === "m321-personal-request-open-blk-1");
  assert.ok(unlockBtn, "Personal block item must expose 1-click unlock request CTA");
  unlockBtn.onClick();
  nodes = ui.render();

  const reasonInput = nodes.find((n) => n["data-testid"] === "m321-personal-request-reason");
  assert.ok(reasonInput);
  reasonInput.onChange({ target: { value: "Needed for repository pull" } });
  nodes = ui.render();

  const submitBtn = nodes.find((n) => n["data-testid"] === "m321-personal-request-submit");
  assert.ok(submitBtn && !submitBtn.disabled);
  await submitBtn.onClick();
  nodes = await ui.settle();

  assert.equal(createdRequests.length, 1);
  assert.equal(createdRequests[0].host, "api.github.com");
  assert.equal(createdRequests[0].port, 443);
});

// ---------------------------------------------------------------------------
// 8. API Client Allowlist, Presets, Volt / Tour Contracts, and i18n Parity
// ---------------------------------------------------------------------------

test("M321 API Client: forwards X-AIGuard-Step-Up header on emergencyContain and suiteEmergencyRevoke", async () => {
  const captured = [];
  const fakeFetch = async (url, init) => {
    if (String(url).endsWith("/api/v1/human/identity")) {
      return Response.json(makeHumanIdentity());
    }
    captured.push({ url: String(url), method: init?.method, headers: init?.headers });
    return Response.json({
      version: 1,
      containment_id: "c-1",
      revocation_receipt_id: "r-1",
      results: [],
    });
  };
  const client = new HumanApiClient("bearer-test", {}, fakeFetch);
  await client.identity();
  client.selectContext("context-admin");

  await client.emergencyContain(
    {
      target_kind: "workspace",
      target_id: "ws-1",
      reason: "Incident contain",
      cut_workspace: true,
      cut_sessions: true,
      revoke_egress: true,
    },
    "step-up-token-abc",
  );
  await client.suiteEmergencyRevoke(
    {
      target_subject: "user@ovpt.ai",
      confirm_subject: "user@ovpt.ai",
      reason: "Immediate revoke",
    },
    "step-up-token-def",
  );

  assert.equal(captured.length, 2);
  assert.equal(captured[0].url, M321_URLS.emergencyContain());
  assert.equal(captured[0].headers["X-AIGuard-Step-Up"], "step-up-token-abc");
  assert.equal(captured[1].url, M321_URLS.suiteEmergencyRevoke());
  assert.equal(captured[1].headers["X-AIGuard-Step-Up"], "step-up-token-def");

  assert.equal(isMfaStepUpRequiredError(new HumanApiError(428, "mfa_step_up_required", "MFA")), true);
  assert.equal(isMfaStepUpRequiredError(new HumanApiError(403, "forbidden", "Nope")), false);
  assert.ok(ADMIN_ROLE_PROFILE_PRESETS.length >= 4);
  assert.ok(PROVIDER_TEMPLATE_PRESETS.length >= 3);
  assert.ok(SIMULATOR_SCENARIO_PRESETS.length >= 3);
  client.close();
});

test("M321 Contracts: Volt header-signout-btn secondary, pure SPA /simulator link, data-tour preservation, and 100% m321 i18n parity", () => {
  // 1. header-signout-btn preserves variant="secondary" (M311 Volt contract)
  const appSrc = readSrc("src/App.tsx");
  assert.match(
    appSrc,
    /<Button\s+variant="secondary"[\s\S]{0,220}data-testid="header-signout-btn"/,
    "header-signout-btn must preserve variant='secondary'",
  );

  // 2. EgressView simulator link intercepts click for pure SPA navigation (LEV-02)
  const egressSrc = readSrc("src/views/EgressView.tsx");
  assert.match(
    egressSrc,
    /data-testid="egress-open-full-simulator"[\s\S]{0,400}onOpenFullSimulator/,
    "EgressView simulator CTA must use SPA navigation bridge instead of full reload",
  );

  // 3. M321 i18n parity & zero hardcoded FR/EN ternaries in new M321 files
  const { fr, en } = loadI18nMessages();
  const frM321 = Object.keys(fr).filter((k) => k.startsWith("m321.")).sort();
  const enM321 = Object.keys(en).filter((k) => k.startsWith("m321.")).sort();
  assert.ok(frM321.length >= 200, `Expected >=200 m321 i18n keys, found ${frM321.length}`);
  assert.deepEqual(frM321, enM321, "m321.* keys must have 100% FR == EN parity");

  for (const rel of [
    "src/components/SuiteReturnBanner.tsx",
    "src/components/EmergencyContainDrawer.tsx",
    "src/components/SuiteProvisionWizardModal.tsx",
    "src/components/SuiteEmergencyRevokeModal.tsx",
    "src/components/PersonalBlocksPanel.tsx",
    "src/m321-suite-model.ts",
  ]) {
    const src = readSrc(rel);
    assert.doesNotMatch(
      src,
      /locale\s*===\s*["'](fr|en)["']|\bisFr\b|\bisEn\b/,
      `${rel} must not contain hardcoded FR/EN locale conditionals`,
    );
  }
});
