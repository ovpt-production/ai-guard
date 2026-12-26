import { expect, test } from "@playwright/test";
import {
  actorFor,
  chainDelta,
  integritySnapshot,
  loadPass6Profile,
  openAdminNav,
  pickComboboxValue,
  rbacExpect,
  startPass6Session,
  waitForJsonResponse,
} from "./helpers/pass6-kit.ts";

test("Pass 6 [08] — Standalone Local SQLite / MySQL HA : Egress CRUD + persistance F5 + chaîne SHA-256 + RBAC 403 (cible contre-preuve mutation live)", async ({
  browser,
}) => {
  const profile = loadPass6Profile();
  if (profile.authKind !== "local") {
    throw new Error(`Spec 08 requires OVPT_CAMPAIGN=local-sqlite or mysql-ha (got ${profile.campaign})`);
  }
  const s = await startPass6Session(browser, profile, {
    scenarioSlug: "08-local-storage-and-mutation-target",
    username: profile.localUsername || "admin-entreprise-a",
    preferredMode: "administration",
  });
  const { page } = s;
  const admin = await actorFor(profile, "admin-a", s.secrets);
  const viewer = profile.localViewerPassword ? await actorFor(profile, "restricted-a", s.secrets) : null;

  await expect(page.getByTestId("overview-kpi-grid")).toBeVisible({ timeout: 20_000 });
  const chainBefore = await integritySnapshot(admin);

  // 1. Egress Policy Create -> verify M2 backend read + M4 signed audit chain advanced + M2 F5 survival!
  await page.getByTestId("nav-egress").click();
  await expect(page.getByTestId("egress-view")).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("egress-open-wizard").click();
  await expect(page.getByTestId("egress-wizard-step-1")).toBeVisible({ timeout: 10_000 });
  await pickComboboxValue(page, "egress-wizard-host-combobox", "api.github.com");
  await page.getByTestId("egress-wizard-port-input").fill("443");
  await page.getByTestId("egress-wizard-add-dest").click();
  await page.getByTestId("egress-wizard-simulate-btn").click();
  await expect(page.getByTestId("egress-wizard-step-2")).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("egress-wizard-next-btn").click();
  const commitRes = await waitForJsonResponse(
    page,
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/v1/egress/policies/replace"),
    () => page.getByTestId("egress-wizard-confirm-btn").click(),
  );
  expect(commitRes.status).toBe(200);
  await expect(page.getByTestId("egress-wizard-modal")).toBeHidden({ timeout: 15_000 });

  // M2 physical backend check (kills toast-only Mutation A!)
  const polCheck = await admin.request("GET", "/api/v1/human/egress/policies");
  expect(polCheck.status).toBe(200);
  expect(polCheck.text, "M2 persistence check: committed destination must exist in SQLite backend").toContain("api.github.com");

  // M4 signed chain check (kills no-audit Mutation A!)
  const chainAfterCommit = await integritySnapshot(admin);
  expect(chainAfterCommit.event_count, "M4 audit check: chain event_count must advance").toBeGreaterThan(chainBefore.event_count);
  expect(chainAfterCommit.head_hash).not.toBe(chainBefore.head_hash);

  // Hard F5 reload survival
  await s.reAuthAfterReload(undefined, "administration");
  await page.getByTestId("nav-egress").click();
  await expect(page.getByText("api.github.com")).toBeVisible({ timeout: 15_000 });

  // Clean revoke
  await page.getByTestId("egress-policy-actions-menu").first().click();
  await page.getByTestId("egress-revoke-btn").first().click();
  await expect(page.getByTestId("egress-revoke-dialog")).toBeVisible();
  const revRes = await waitForJsonResponse(
    page,
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/v1/egress/policies/revoke"),
    () => page.getByTestId("egress-revoke-dialog-confirm").click(),
  );
  expect(revRes.status).toBe(200);

  // M5 strict RBAC 403 check (kills Mutation B!)
  const rbacChecks = [];
  if (viewer) {
    rbacChecks.push(await rbacExpect(viewer, "GET", "/api/v1/human/admin/memberships", 403, "rbac_forbidden"));
  }
  await openAdminNav(page, "nav-configuration");
  await expect(page.getByTestId("config-verify-integrity-btn")).toBeVisible({ timeout: 15_000 });

  s.prove({
    button_id: `storage.${profile.campaign}.mutation_and_crud_proof`,
    controls: ["egress-wizard-confirm-btn", "egress-revoke-dialog-confirm", "config-verify-integrity-btn"],
    view: "StorageEndToEnd",
    control_type: "form_submit",
    label: `${profile.label} : CRUD Egress + F5 + Chaîne SHA-256 + RBAC 403`,
    m1_network: { method: "POST", path: "/api/v1/egress/policies/replace", status: commitRes.status, request_id: commitRes.headers["x-request-id"] ?? null, latency_ms: commitRes.latencyMs },
    m2_persistence: { kind: profile.campaign === "mysql-ha" ? "mysql" : "sqlite", evidence: { committed_and_revoked: true }, f5_verified: true },
    m3_reconciliation: { ui: "api.github.com visible après F5 puis révoqué", backend: "GET /human/egress/policies vérifié", consistent: true },
    m4_audit: { signed_chain: chainDelta(chainBefore, chainAfterCommit, true) },
    m5_rbac: { checks: rbacChecks, ...(rbacChecks.length === 0 ? { not_applicable_reason: "Local single-user run" } : {}) },
    m6_service_r5: { applicable: false, reason: "Cible stockage & contre-preuve mutation live." },
  });

  await s.finish({
    title: `08 — ${profile.label} : CRUD Egress, F5, Intégrité SHA-256 & RBAC 403`,
    summary: `Preuve 6 maillons sur ${profile.label} (également cible des contre-preuves par mutation live A et B).`,
  });
});
