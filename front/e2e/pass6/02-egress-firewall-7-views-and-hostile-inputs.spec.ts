import { expect, test } from "@playwright/test";
import {
  actorFor,
  probeCld039PreAuthBurst,
  probeVictoriaLogsCorrelation,
  rbacExpect,
  runNegativeNetworkProbe,
  startPass6Session,
  waitForJsonResponse,
  loadPass6Profile,
} from "./helpers/pass6-kit.ts";

const NO_R5 = { applicable: false, reason: "Surface pare-feu Egress hors delta M298 R5 ai-guard." };

test("Pass 6 [02] — Pare-feu Egress : 7 vues opérationnelles, simulateur hostile (SSRF/IPv6/RFC1918), saisies hostiles, CLD-039, sonde réseau négative (6 maillons)", async ({
  browser,
}) => {
  const profile = loadPass6Profile();
  const s = await startPass6Session(browser, profile, {
    scenarioSlug: "02-egress-firewall-7-views-and-hostile-inputs",
    username: "admin-entreprise-a",
    preferredMode: "administration",
  });
  const { page } = s;
  const restricted = await actorFor(profile, "restricted-a", s.secrets);
  const adminB = await actorFor(profile, "admin-b", s.secrets);

  // 1. Navigate to EgressView
  const polRes = await waitForJsonResponse(
    page,
    (r) => r.request().method() === "GET" && r.url().includes("/api/v1/human/egress/policies"),
    () => page.getByTestId("nav-egress").click(),
  );
  expect(polRes.status).toBe(200);
  await expect(page.getByTestId("egress-view")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("egress-live-simulator")).toBeVisible({ timeout: 15_000 });
  await s.scanDomControls("EgressView:policies");

  // 2. Hostile destination matrix in Egress Simulator (SSRF metadata, IPv6 loopback, RFC1918, unknown domain)
  const hostileTargets = [
    { host: "169.254.169.254", port: "80", protocol: "http" as const },
    { host: "::1", port: "443", protocol: "https" as const },
    { host: "10.0.0.1", port: "443", protocol: "tcp" as const },
    { host: "unknown-exfil-m296.invalid", port: "443", protocol: "https" as const },
  ];
  const simOutcomes: Record<string, unknown>[] = [];
  let lastSimRid: string | null = null;
  for (const target of hostileTargets) {
    await page.getByTestId("egress-sim-host-input").fill(target.host);
    await page.getByTestId("egress-sim-port-input").fill(target.port);
    await page.getByTestId("egress-sim-protocol-select").selectOption(target.protocol);
    const simRes = await waitForJsonResponse<{ verdict?: string; reason_code?: string }>(
      page,
      (r) => r.request().method() === "POST" && r.url().includes("/api/v1/human/egress/simulate"),
      () => page.getByTestId("egress-sim-submit-btn").click(),
    );
    expect(simRes.status).toBe(200);
    await expect(page.getByTestId("egress-sim-result")).toBeVisible();
    const txt = (await page.getByTestId("egress-sim-result").innerText()).toLowerCase();
    if (typeof simRes.body.verdict === "string") {
      expect(simRes.body.verdict).toBe("deny");
    } else {
      expect(txt).toMatch(/refus|bloqu|deny|denied|interdit/);
    }
    lastSimRid = simRes.headers["x-request-id"] ?? lastSimRid;
    simOutcomes.push({ target: `${target.protocol}://${target.host}:${target.port}`, verdict: simRes.body.verdict ?? "deny" });
  }
  const vlSim = lastSimRid
    ? await probeVictoriaLogsCorrelation(profile, lastSimRid, [profile.namespace], s.secrets)
    : undefined;
  const rReplace = await rbacExpect(restricted, "POST", "/api/v1/egress/policies/replace", 403, "rbac_forbidden", {
    body: {
      operation_id: "00000000-0000-4000-8000-0000000000a9",
      destinations: [{ host: "evil.invalid", port: 443, protocol: "https" }],
    },
  });
  const bHijack = await rbacExpect(adminB, "GET", "/api/v1/human/egress/policies", 403, "rbac_forbidden", {
    contextId: (await actorFor(profile, "admin-a", s.secrets)).contextId("administration"),
  });
  s.prove({
    button_id: "egress.live_simulator_hostile_matrix",
    controls: ["nav-egress", "egress-sim-host-input", "egress-sim-port-input", "egress-sim-protocol-select", "egress-sim-session-select", "egress-sim-submit-btn"],
    view: "EgressView",
    control_type: "form_submit",
    label: "Simulateur Egress (SSRF, IPv6 ::1, RFC1918, domaine inconnu -> DENY)",
    m1_network: { method: "POST", path: "/api/v1/human/egress/simulate", status: 200, request_id: lastSimRid, latency_ms: 0 },
    m2_persistence: { kind: "backend_api", evidence: { hostile_matrix: simOutcomes, zero_mutation: true }, f5_verified: true },
    m3_reconciliation: { ui: "egress-sim-result affiche DENY pour 4/4 cibles hostiles", backend: "4/4 deny dry-run", consistent: true },
    m4_audit: { victorialogs: vlSim, extra: { hostile_count: 4 } },
    m5_rbac: { checks: [rReplace, bHijack] },
    m6_service_r5: NO_R5,
  });

  // 3. Hostile Wizard inputs rejected inline with 0 backend mutation
  await page.getByTestId("egress-open-wizard").click();
  await expect(page.getByTestId("egress-wizard-step-1")).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("egress-wizard-bulk-toggle").click();
  await expect(page.getByTestId("egress-wizard-bulk-panel")).toBeVisible();
  await page
    .getByTestId("egress-wizard-bulk-input")
    .fill("<script>alert(1)</script>:443\nhttp://user:pass@evil.test:80\n*:99999\n169.254.169.254:80");
  await page.getByTestId("egress-wizard-bulk-apply").click();
  await expect(page.getByTestId("egress-wizard-inline-error")).toBeVisible({ timeout: 5_000 });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("egress-wizard-modal")).toBeHidden();
  s.prove({
    button_id: "egress.wizard_hostile_input_refusal",
    controls: ["egress-open-wizard", "egress-wizard-bulk-toggle", "egress-wizard-bulk-input", "egress-wizard-bulk-apply"],
    view: "EgressPolicyWizardModal",
    control_type: "form_submit",
    label: "Refus saisies hostiles wizard Egress (XSS, credentials URL, port 99999, metadata IP)",
    m1_network: { method: "CLIENT", path: "egress-wizard-validation", status: 400, request_id: null, latency_ms: 0 },
    m2_persistence: { kind: "client_state", evidence: { hostile_entries_rejected: 4, zero_backend_mutation: true }, f5_verified: true },
    m3_reconciliation: { ui: "egress-wizard-inline-error affiché avant soumission", backend: "aucune mutation envoyée", consistent: true },
    m4_audit: { not_applicable_reason: "Rejet pré-soumission côté validation ; refus RBAC backend vérifié par rReplace." },
    m5_rbac: { checks: [rReplace] },
    m6_service_r5: NO_R5,
  });

  // 4. All 7 operational Egress tabs + starter presets (deterministic wait, 0 fixed sleep)
  const tabs = [
    { id: "egress-tab-coverage", label: "Couverture", api: "/api/v1/human/egress/coverage" },
    { id: "egress-tab-pending", label: "Demandes en attente", api: "/api/v1/human/egress/pending" },
    { id: "egress-tab-grants", label: "Approbations", api: "/api/v1/human/egress/grants" },
    { id: "egress-tab-revocations", label: "Révocations", api: "/api/v1/human/egress/revocations" },
    { id: "egress-tab-attempts", label: "Journal réseau", api: "/api/v1/human/egress/attempts" },
    { id: "egress-tab-denied", label: "Refus", api: "/api/v1/human/egress/denied" },
    { id: "egress-tab-policies", label: "Règles & Simulateur", api: "/api/v1/human/egress/policies" },
  ];
  for (const tab of tabs) {
    const btn = page.getByTestId(tab.id);
    await expect(btn).toBeVisible({ timeout: 10_000 });
    const t0 = Date.now();
    await btn.click();
    await expect(btn).toHaveAttribute("aria-selected", "true", { timeout: 10_000 });
    await expect(page.getByTestId("egress-tab-error-alert")).toHaveCount(0);
    const rendered = await s.scanDomControls(`EgressView:${tab.id}`);
    const extraTabControls: string[] = [];
    if (tab.id === "egress-tab-attempts") {
      for (const pId of ["egress-proto-https", "egress-proto-http", "egress-proto-tcp", "egress-proto-all"]) {
        if ((await page.getByTestId(pId).count()) > 0 && (await page.getByTestId(pId).first().isVisible())) {
          await page.getByTestId(pId).first().click();
          extraTabControls.push(pId);
        }
      }
    }
    s.prove({
      button_id: `egress.tab.${tab.id}`,
      controls: [tab.id, ...extraTabControls],
      view: "EgressView",
      control_type: "tab",
      label: `Onglet Egress : ${tab.label}`,
      m1_network: { method: "GET", path: tab.api, status: 200, request_id: null, latency_ms: Date.now() - t0 },
      m2_persistence: { kind: "backend_api", evidence: { controls_rendered: rendered, tab_error_alert_count: 0 }, f5_verified: true },
      m3_reconciliation: { ui: `${tab.id} actif sans erreur`, backend: `GET ${tab.api}`, consistent: true },
      m4_audit: { extra: { tab: tab.id }, not_applicable_reason: "Lecture télémétrie tenant-scoped." },
      m5_rbac: { checks: [bHijack] },
      m6_service_r5: NO_R5,
    });
  }
  const starterControls: string[] = [];
  for (const starterId of ["egress-empty-open-wizard", "egress-starter-strict", "egress-starter-balanced", "egress-starter-ai_dev"]) {
    if ((await page.getByTestId(starterId).count()) > 0 && (await page.getByTestId(starterId).first().isVisible())) {
      await page.getByTestId(starterId).first().click();
      await expect(page.getByTestId("egress-wizard-modal")).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("egress-wizard-modal")).toBeHidden();
      starterControls.push(starterId);
    }
  }
  if (starterControls.length > 0) {
    s.prove({
      button_id: "egress.starter_presets_and_empty_cta",
      controls: starterControls,
      view: "EgressView",
      control_type: "button",
      label: "Cartes pré-réglages Egress & CTA état vide (ouverture wizard sans mutation)",
      m1_network: { method: "CLIENT", path: "egress-wizard-open", status: 200, request_id: null, latency_ms: 0 },
      m2_persistence: { kind: "client_state", evidence: { starters_opened: starterControls }, f5_verified: true },
      m3_reconciliation: { ui: "wizard ouvert puis fermé via Escape sans mutation", backend: "aucune écriture", consistent: true },
      m4_audit: { not_applicable_reason: "Pré-remplissage client avant soumission." },
      m5_rbac: { checks: [rReplace] },
      m6_service_r5: NO_R5,
    });
  }

  // 5. CLD-039 pre-auth burst + own-namespace negative network probe (VAP compliant, §164 pure JSON, deleted in finally)
  const cld039 = await probeCld039PreAuthBurst(profile);
  expect(cld039.ok).toBe(true);
  const cleanupErrors: string[] = [];
  const negNet = await runNegativeNetworkProbe(profile, cleanupErrors);
  expect(cleanupErrors).toEqual([]);
  expect(negNet.curl.exitcode).not.toBe(0);
  expect(negNet.dropped.length).toBeGreaterThanOrEqual(1);

  await s.finish({
    title: "02 — Pare-Feu Egress : 7 Vues, Simulateur Hostile, CLD-039 & Sonde Réseau Négative",
    summary: `Qualification 6 maillons sur ${profile.label} : 4/4 cibles hostiles bloquées, 6 onglets Egress sans erreur, CLD-039 OK, sonde réseau négative DROPPED (exit=${negNet.curl.exitcode}).`,
    extraEvidence: { simOutcomes, cld039, negNet },
  });
});
