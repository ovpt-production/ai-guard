import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  actorFor,
  chainDelta,
  integritySnapshot,
  loadHandoffUser,
  loadPass6Profile,
  pickComboboxValue,
  probeVictoriaLogsCorrelation,
  rbacExpect,
  startPass6Session,
  waitForJsonResponse,
} from "./helpers/pass6-kit.ts";

const NO_R5 = { applicable: false, reason: "CRUD Egress hors delta M298 R5 ai-guard." };

test("Pass 6 [03] — Cycle complet politique Egress : CRUD 3 étapes, recherche, inspection, duplication, export 0 secret, révocation + F5 + isolation A≠B (6 maillons)", async ({
  browser,
}) => {
  const profile = loadPass6Profile();
  const s = await startPass6Session(browser, profile, {
    scenarioSlug: "03-egress-crud-export-revoke-and-isolation",
    username: "admin-entreprise-a",
    preferredMode: "administration",
  });
  const { page } = s;
  const adminAUser = loadHandoffUser(profile, "admin-entreprise-a");
  const adminA = await actorFor(profile, "admin-a", s.secrets);
  const adminB = await actorFor(profile, "admin-b", s.secrets);
  const restricted = await actorFor(profile, "restricted-a", s.secrets);

  await page.getByTestId("nav-egress").click();
  await expect(page.getByTestId("egress-view")).toBeVisible({ timeout: 20_000 });
  const chainBefore = await integritySnapshot(adminA);

  // 1. Wizard 3-step CRUD (bulk, filter, remove, clear-all, combobox add, simulate, back, confirm)
  await page.getByTestId("egress-open-wizard").click();
  await expect(page.getByTestId("egress-wizard-step-1")).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("egress-wizard-bulk-toggle").click();
  await expect(page.getByTestId("egress-wizard-bulk-panel")).toBeVisible();
  await page
    .getByTestId("egress-wizard-bulk-input")
    .fill("pypi.org:443\ndocs.rs:443\nregistry.npmjs.org:443\ncrates.io:443\napi.github.com:443\nhuggingface.co:443\ngithub.com:443");
  await page.getByTestId("egress-wizard-bulk-apply").click();
  await expect(page.getByTestId("egress-wizard-dest-filter")).toBeVisible({ timeout: 5_000 });
  await page.getByTestId("egress-wizard-dest-filter").fill("docs.rs");
  await page.getByTestId("egress-wizard-dest-filter").fill("");
  await page.getByTestId("egress-wizard-remove-dest-1").click();
  await page.getByTestId("egress-wizard-clear-all").click();

  await pickComboboxValue(page, "egress-wizard-host-combobox", "api.github.com");
  await page.getByTestId("egress-wizard-port-input").fill("443");
  await page.getByTestId("egress-wizard-add-dest").click();

  await pickComboboxValue(page, "egress-wizard-host-combobox", "crates.io");
  await page.getByTestId("egress-wizard-port-input").fill("443");
  await page.getByTestId("egress-wizard-add-dest").click();

  const simRes = await waitForJsonResponse(
    page,
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/v1/human/policy/simulate"),
    () => page.getByTestId("egress-wizard-simulate-btn").click(),
  );
  expect(simRes.status).toBe(200);
  await expect(page.getByTestId("egress-wizard-step-2")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("egress-wizard-sim-summary")).toBeVisible();

  await page.getByTestId("egress-wizard-back-btn").click();
  await expect(page.getByTestId("egress-wizard-step-1")).toBeVisible();
  await page.getByTestId("egress-wizard-simulate-btn").click();
  await expect(page.getByTestId("egress-wizard-step-2")).toBeVisible({ timeout: 15_000 });

  await page.getByTestId("egress-wizard-next-btn").click();
  await expect(page.getByTestId("egress-wizard-step-3")).toBeVisible();
  const commitRes = await waitForJsonResponse(
    page,
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/v1/egress/policies/replace"),
    () => page.getByTestId("egress-wizard-confirm-btn").click(),
  );
  expect(commitRes.status).toBe(200);
  await expect(page.getByTestId("egress-wizard-modal")).toBeHidden({ timeout: 20_000 });
  await expect(page.getByTestId("egress-policy-card").first()).toBeVisible({ timeout: 15_000 });

  // M2 physical backend check + A != B isolation
  const polA = await adminA.request("GET", "/api/v1/human/egress/policies");
  expect(polA.status).toBe(200);
  expect(polA.text).toContain("api.github.com");
  expect(polA.text).toContain("crates.io");
  const polB = await adminB.request("GET", "/api/v1/human/egress/policies");
  expect(polB.status).toBe(200);
  expect(polB.text).not.toContain("crates.io");

  // Hard F5 reload persistence proof
  await s.reAuthAfterReload(adminAUser, "administration");
  await page.getByTestId("nav-egress").click();
  await expect(page.getByTestId("egress-policy-card").first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("api.github.com")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("crates.io")).toBeVisible({ timeout: 15_000 });

  const chainAfterCommit = await integritySnapshot(adminA);
  const commitRid = commitRes.headers["x-request-id"] ?? null;
  const vlCommit = commitRid ? await probeVictoriaLogsCorrelation(profile, commitRid, [profile.namespace], s.secrets) : undefined;
  const rbacDeny = await rbacExpect(restricted, "POST", "/api/v1/egress/policies/replace", 403, "rbac_forbidden", {
    body: { operation_id: "00000000-0000-4000-8000-0000000000b1", destinations: [{ host: "crates.io", port: 443, protocol: "https" }] },
  });

  s.prove({
    button_id: "egress.wizard_create_commit",
    controls: [
      "egress-wizard-dest-filter",
      "egress-wizard-remove-dest-1",
      "egress-wizard-clear-all",
      "egress-wizard-host-combobox",
      "egress-wizard-port-input",
      "egress-wizard-add-dest",
      "egress-wizard-simulate-btn",
      "egress-wizard-back-btn",
      "egress-wizard-next-btn",
      "egress-wizard-confirm-btn",
    ],
    view: "EgressPolicyWizardModal",
    control_type: "form_submit",
    label: "Wizard 3 étapes Egress (bulk, filter, remove, clear, combobox, simulate, back, confirm)",
    m1_network: { method: "POST", path: "/api/v1/egress/policies/replace", status: commitRes.status, request_id: commitRid, latency_ms: commitRes.latencyMs },
    m2_persistence: { kind: "sqlite", evidence: { committed: ["api.github.com:443", "crates.io:443"], admin_b_isolated: true }, f5_verified: true },
    m3_reconciliation: { ui: "egress-policy-card affiche api.github.com et crates.io après F5", backend: "GET /human/egress/policies conforme", consistent: true },
    m4_audit: { signed_chain: chainDelta(chainBefore, chainAfterCommit, true), victorialogs: vlCommit },
    m5_rbac: { checks: [rbacDeny] },
    m6_service_r5: NO_R5,
  });

  // 2. Search + Policy actions menu: Inspect, Duplicate, Export (0 secret), Revoke + F5
  await page.getByTestId("egress-dest-search").fill("crates.io");
  await expect(page.getByText("crates.io")).toBeVisible();
  await page.getByTestId("egress-dest-search").fill("");

  await page.getByTestId("egress-policy-actions-menu").first().click();
  await page.getByTestId("egress-inspect-btn").first().click();
  await expect(page.getByRole("dialog").first()).toBeVisible({ timeout: 8_000 });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 8_000 });

  await page.getByTestId("egress-policy-actions-menu").first().click();
  await page.getByTestId("egress-duplicate-btn").first().click();
  await expect(page.getByTestId("egress-wizard-modal")).toBeVisible({ timeout: 10_000 });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("egress-wizard-modal")).toBeHidden();

  await page.getByTestId("egress-policy-actions-menu").first().click();
  const [dl] = await Promise.all([page.waitForEvent("download"), page.getByTestId("egress-export-btn").first().click()]);
  const exportedText = readFileSync((await dl.path())!, "utf8");
  expect(exportedText).toContain("api.github.com");
  expect(exportedText).not.toContain("Bearer ");

  await page.getByTestId("egress-policy-actions-menu").first().click();
  await page.getByTestId("egress-revoke-btn").first().click();
  await expect(page.getByTestId("egress-revoke-dialog")).toBeVisible({ timeout: 8_000 });
  const revRes = await waitForJsonResponse(
    page,
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/v1/egress/policies/revoke"),
    () => page.getByTestId("egress-revoke-dialog-confirm").click(),
  );
  expect(revRes.status).toBe(200);
  await expect(page.getByTestId("egress-revoke-dialog")).toBeHidden({ timeout: 15_000 });

  await s.reAuthAfterReload(adminAUser, "administration");
  await page.getByTestId("nav-egress").click();
  const polAfterRev = await adminA.request("GET", "/api/v1/human/egress/policies");
  expect(polAfterRev.status).toBe(200);
  const itemsAfter = (polAfterRev.json<{ items?: Array<{ status?: string }> }>().items ?? []).filter(
    (p) => p.status !== "revoked" && p.status !== "revoke_requested",
  );
  expect(itemsAfter).toHaveLength(0);

  const chainAfterRev = await integritySnapshot(adminA);
  const revRid = revRes.headers["x-request-id"] ?? null;
  const vlRev = revRid ? await probeVictoriaLogsCorrelation(profile, revRid, [profile.namespace], s.secrets) : undefined;
  const rbacRevDeny = await rbacExpect(restricted, "POST", "/api/v1/egress/policies/revoke", 403, "rbac_forbidden", {
    body: { operation_id: "00000000-0000-4000-8000-0000000000b2", reason: "unauthorized" },
  });

  s.prove({
    button_id: "egress.policy_menu_inspect_duplicate_export_revoke",
    controls: ["egress-dest-search", "egress-policy-actions-menu", "egress-inspect-btn", "egress-duplicate-btn", "egress-export-btn", "egress-revoke-btn", "egress-revoke-dialog-confirm"],
    view: "EgressView",
    control_type: "menu_item",
    label: "Menu ... Politique Egress (recherche, inspection, duplication, export 0 secret, révocation durable)",
    m1_network: { method: "POST", path: "/api/v1/egress/policies/revoke", status: revRes.status, request_id: revRid, latency_ms: revRes.latencyMs },
    m2_persistence: { kind: "sqlite", evidence: { exported_filename: dl.suggestedFilename(), active_policies_after_revoke: 0 }, f5_verified: true },
    m3_reconciliation: { ui: "politique révoquée disparue après F5", backend: "0 politique active en base", consistent: true },
    m4_audit: { signed_chain: chainDelta(chainAfterCommit, chainAfterRev, true), victorialogs: vlRev },
    m5_rbac: { checks: [rbacRevDeny] },
    m6_service_r5: NO_R5,
  });

  await s.finish({
    title: "03 — Cycle Complet Politique Egress : CRUD, Export Zéro-Secret & Révocation Durable",
    summary: `Preuve 6 maillons sur ${profile.label} : création, persistance F5, isolation A ≠ B, export zéro-secret, révocation durable et chaîne SHA-256 monotone.`,
    extraEvidence: { exported_filename: dl.suggestedFilename() },
  });
});
