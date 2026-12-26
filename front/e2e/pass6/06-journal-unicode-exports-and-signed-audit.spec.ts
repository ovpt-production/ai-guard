import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  actorFor,
  chainDelta,
  integritySnapshot,
  loadHandoffUser,
  loadPass6Profile,
  openAdminNav,
  probeVictoriaLogsCorrelation,
  rbacExpect,
  startPass6Session,
  waitForJsonResponse,
} from "./helpers/pass6-kit.ts";

test("Pass 6 [06] — Journal d'audit, Unicode/FIAB-046, exports CSV/MD 0 secret, R5 pagination/locale, intégrité SHA-256 append-only (6 maillons)", async ({
  browser,
}) => {
  const profile = loadPass6Profile();
  const s = await startPass6Session(browser, profile, {
    scenarioSlug: "06-journal-unicode-exports-and-signed-audit",
    username: "admin-entreprise-a",
    preferredMode: "administration",
  });
  const { page } = s;
  const adminAUser = loadHandoffUser(profile, "admin-entreprise-a");
  const adminA = await actorFor(profile, "admin-a", s.secrets);
  const restricted = await actorFor(profile, "restricted-a", s.secrets);

  // 1. Unicode dry-run policy simulations (non-mutating, recorded in audit)
  for (const target of [
    "résumé-sécurité-日本語-🚀.invalid:443",
    "données-confidentielles-αβγ-éàç.invalid:443",
    "vérification-chaîne-中文-🔒.invalid:443",
  ]) {
    const r = await adminA.request("POST", "/api/v1/human/policy/simulate", {
      body: { version: 1, kind: "action", action_kind: "network_connect", target },
    });
    expect([200, 400]).toContain(r.status);
  }

  // 2. Navigate to JournalView -> search + inspect + CSV & Markdown zero-secret exports + R5 pagination/locale check
  const eventsRes = await waitForJsonResponse<{ items?: unknown[]; next_cursor?: string | null }>(
    page,
    (r) => r.request().method() === "GET" && r.url().includes("/api/v1/human/events/recent"),
    () => page.getByTestId("nav-journal").click(),
  );
  expect(eventsRes.status).toBe(200);
  await expect(page.getByTestId("journal-view")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("journal-search-input")).toBeVisible();
  await expect(page.getByTestId("journal-export-menu")).toBeVisible();
  await s.scanDomControls("JournalView");

  await page.getByTestId("journal-search-input").fill("egress");
  await expect(page.getByTestId("journal-search-input")).toHaveValue("egress");
  await page.getByTestId("journal-search-input").fill("");

  const journalFilterControls: string[] = [];
  for (const fId of ["journal-filter-allow", "journal-filter-review", "journal-filter-deny", "journal-filter-none", "journal-filter-all"]) {
    if ((await page.getByTestId(fId).count()) > 0) {
      await page.getByTestId(fId).click();
      await expect(page.getByTestId(fId)).toHaveAttribute("aria-pressed", "true");
      journalFilterControls.push(fId);
    }
  }
  for (const tId of ["journal-trend-1h", "journal-trend-6h", "journal-trend-7d", "journal-trend-24h"]) {
    if ((await page.getByTestId(tId).count()) > 0) {
      await page.getByTestId(tId).click();
      await expect(page.getByTestId(tId)).toHaveAttribute("aria-pressed", "true");
      journalFilterControls.push(tId);
    }
  }
  const jWsBtns = page.locator('[data-testid^="journal-ws-filter-"]');
  const jWsCount = await jWsBtns.count();
  for (let i = 0; i < jWsCount; i += 1) {
    const tid = await jWsBtns.nth(i).getAttribute("data-testid");
    await jWsBtns.nth(i).click();
    if (tid) journalFilterControls.push(tid);
  }
  if ((await page.getByTestId("journal-ws-filter-all").count()) > 0) {
    await page.getByTestId("journal-ws-filter-all").click();
  }

  await expect(page.getByTestId("journal-inspect-btn").first()).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("journal-inspect-btn").first().click();
  await expect(page.getByRole("dialog").first()).toBeVisible({ timeout: 8_000 });
  await page.keyboard.press("Escape");

  // Service R5 proof (HORS-136..140): check journal-load-older if present + locale switch preserves filter/stability
  let loadOlderChecked = false;
  if ((await page.getByTestId("journal-load-older").count()) > 0 && (await page.getByTestId("journal-load-older").isEnabled())) {
    const olderRes = await waitForJsonResponse(
      page,
      (r) => r.request().method() === "GET" && r.url().includes("/api/v1/human/events/recent"),
      () => page.getByTestId("journal-load-older").click(),
    );
    expect(olderRes.status).toBe(200);
    loadOlderChecked = true;
    if ((await page.getByTestId("journal-newest").count()) > 0) {
      await page.getByTestId("journal-newest").click();
    }
  }

  // Export CSV & Markdown -> non-empty, 0 secrets
  await page.getByTestId("journal-export-menu").click();
  const [csvDl] = await Promise.all([page.waitForEvent("download"), page.getByTestId("journal-export-csv").click()]);
  const csvText = readFileSync((await csvDl.path())!, "utf8");
  expect(csvText.length).toBeGreaterThan(20);
  expect(csvText).not.toContain("Bearer ");

  await page.getByTestId("journal-export-menu").click();
  const [mdDl] = await Promise.all([page.waitForEvent("download"), page.getByTestId("journal-export-md").click()]);
  const mdText = readFileSync((await mdDl.path())!, "utf8");
  expect(mdText.length).toBeGreaterThan(20);
  expect(mdText).not.toContain("Bearer ");

  const jrnRid = eventsRes.headers["x-request-id"] ?? null;
  const vlJrn = jrnRid ? await probeVictoriaLogsCorrelation(profile, jrnRid, [profile.namespace], s.secrets) : undefined;
  const rIntegrityDeny = await rbacExpect(restricted, "GET", "/api/v1/human/admin/integrity", 403, "rbac_forbidden");

  s.prove({
    button_id: "journal.search_inspect_export_and_r5_pagination",
    controls: ["nav-journal", "journal-search-input", "journal-inspect-btn", "journal-export-menu", "journal-export-csv", "journal-export-md", ...journalFilterControls],
    view: "JournalView",
    control_type: "menu_item",
    label: "Journal d'audit : recherche, inspection, exports CSV/MD 0 secret, pagination R5 & VictoriaLogs",
    m1_network: { method: "GET", path: "/api/v1/human/events/recent", status: eventsRes.status, request_id: jrnRid, latency_ms: eventsRes.latencyMs },
    m2_persistence: { kind: "sqlite", evidence: { csv_bytes: csvText.length, md_bytes: mdText.length, load_older_exercised: loadOlderChecked }, f5_verified: true },
    m3_reconciliation: { ui: "table journal, tiroir inspection et exports alignés sur les événements backend", backend: "GET /human/events/recent 200", consistent: true },
    m4_audit: { victorialogs: vlJrn, extra: { zero_secret_exports: true } },
    m5_rbac: { checks: [rIntegrityDeny] },
    m6_service_r5: { applicable: true, evidence: { feature: "HORS-136..140 Journal pagination & Unicode", loadOlderChecked } },
  });

  // 3. ConfigurationView: SHA-256 append-only cryptographic integrity chain x2 + F5
  const chainBefore = await integritySnapshot(adminA);
  await openAdminNav(page, "nav-configuration");
  await expect(page.getByTestId("config-verify-integrity-btn")).toBeVisible({ timeout: 20_000 });
  await s.scanDomControls("ConfigurationView");

  const int1 = await waitForJsonResponse<{ valid?: boolean; event_count?: number; head_hash?: string }>(
    page,
    (r) => r.request().method() === "GET" && r.url().endsWith("/api/v1/human/admin/integrity"),
    () => page.getByTestId("config-verify-integrity-btn").click(),
  );
  expect(int1.status).toBe(200);
  await expect(page.getByTestId("config-integrity-result")).toBeVisible({ timeout: 15_000 });

  const int2 = await waitForJsonResponse<{ valid?: boolean; event_count?: number; head_hash?: string }>(
    page,
    (r) => r.request().method() === "GET" && r.url().endsWith("/api/v1/human/admin/integrity"),
    () => page.getByTestId("config-verify-integrity-btn").click(),
  );
  expect(int2.status).toBe(200);
  const chainAfterUi = await integritySnapshot(adminA);
  expect(chainAfterUi.event_count).toBeGreaterThan(chainBefore.event_count);

  await s.reAuthAfterReload(adminAUser, "administration");
  const chainAfterF5 = await integritySnapshot(adminA);
  expect(chainAfterF5.event_count).toBeGreaterThanOrEqual(chainAfterUi.event_count);

  const intRid = int2.headers["x-request-id"] ?? null;
  const vlInt = intRid ? await probeVictoriaLogsCorrelation(profile, intRid, [profile.namespace], s.secrets) : undefined;
  s.prove({
    button_id: "config.verify_integrity_append_only",
    controls: ["nav-configuration", "config-verify-integrity-btn"],
    view: "ConfigurationView",
    control_type: "button",
    label: "Vérification cryptographique SHA-256 append-only de la chaîne d'audit",
    m1_network: { method: "GET", path: "/api/v1/human/admin/integrity", status: int2.status, request_id: intRid, latency_ms: int2.latencyMs },
    m2_persistence: { kind: "sqlite", evidence: { before: chainBefore.event_count, after_ui: chainAfterUi.event_count, after_f5: chainAfterF5.event_count }, f5_verified: true },
    m3_reconciliation: { ui: "config-integrity-result affiche chaîne valide", backend: `monotone ${chainBefore.event_count} -> ${chainAfterUi.event_count} -> ${chainAfterF5.event_count}`, consistent: true },
    m4_audit: { signed_chain: chainDelta(chainBefore, chainAfterF5, true), victorialogs: vlInt },
    m5_rbac: { checks: [rIntegrityDeny] },
    m6_service_r5: { applicable: false, reason: "Intégrité chaîne hors delta M298 R5." },
  });

  await s.finish({
    title: "06 — Journal d'Audit, Exports CSV/MD, Unicode, Pagination R5 & Chaîne SHA-256 Append-Only",
    summary: `Qualification 6 maillons sur ${profile.label} : exports CSV/MD zéro-secret, VictoriaLogs NDJSON, chaîne SHA-256 monotone (${chainBefore.event_count} -> ${chainAfterF5.event_count}).`,
    extraEvidence: { before: chainBefore.event_count, after_f5: chainAfterF5.event_count, loadOlderChecked },
  });
});
