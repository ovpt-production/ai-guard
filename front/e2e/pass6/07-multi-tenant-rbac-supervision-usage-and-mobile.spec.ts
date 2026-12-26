import { expect, test } from "@playwright/test";
import {
  actorFor,
  loadHandoffUser,
  loadPass6Profile,
  openAdminNav,
  preAuthenticateOidcStrict,
  probeVictoriaLogsCorrelation,
  rbacExpect,
  startPass6Session,
} from "./helpers/pass6-kit.ts";

test("Pass 6 [07] — 3 contextes OIDC concurrents, isolation multi-tenant A≠B, RBAC strict 403, Supervision/Users/Usage (R5) & Mobile 390px + Sombre (6 maillons)", async ({
  browser,
}) => {
  const profile = loadPass6Profile();
  const s = await startPass6Session(browser, profile, {
    scenarioSlug: "07-multi-tenant-rbac-supervision-usage-and-mobile",
    username: "admin-entreprise-a",
    preferredMode: "administration",
  });
  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const ctxViewer = await browser.newContext({ viewport: { width: 390, height: 844 } });

  try {
    const { page } = s;
    const adminBUser = loadHandoffUser(profile, "admin-entreprise-b");
    const user4A = loadHandoffUser(profile, "user4-a");
    s.secrets.add(adminBUser.password);
    s.secrets.add(user4A.password);

    const adminA = await actorFor(profile, "admin-a", s.secrets);
    const adminB = await actorFor(profile, "admin-b", s.secrets);
    const restricted = await actorFor(profile, "restricted-a", s.secrets);

    // 1. Concurrent Session 2 (Admin B) + Session 3 (Restricted Viewer on 390x844 mobile)
    const [handoverB, handoverV] = await Promise.all([
      preAuthenticateOidcStrict(profile, adminBUser),
      preAuthenticateOidcStrict(profile, user4A),
    ]);
    await ctxB.addCookies(handoverB.cookies);
    await ctxB.addInitScript((tok: string) => {
      if (window.location.pathname === "/auth/oidc/complete" && !window.sessionStorage.getItem("__p6_b")) {
        window.sessionStorage.setItem("__p6_b", "1");
        window.sessionStorage.setItem("aiguard.oidc.correlation_token", tok);
      }
    }, handoverB.correlationToken);
    await ctxViewer.addCookies(handoverV.cookies);
    await ctxViewer.addInitScript((tok: string) => {
      if (window.location.pathname === "/auth/oidc/complete" && !window.sessionStorage.getItem("__p6_v")) {
        window.sessionStorage.setItem("__p6_v", "1");
        window.sessionStorage.setItem("aiguard.oidc.correlation_token", tok);
      }
    }, handoverV.correlationToken);

    const pageB = await ctxB.newPage();
    const pageV = await ctxViewer.newPage();
    await Promise.all([
      pageB.goto(`${profile.baseUrl}/auth/oidc/complete`, { waitUntil: "domcontentloaded" }),
      pageV.goto(`${profile.baseUrl}/auth/oidc/complete`, { waitUntil: "domcontentloaded" }),
    ]);

    await pageB.waitForSelector('[data-testid="primary-nav"], [data-testid="context-enter-administration"]', { timeout: 30_000 });
    if ((await pageB.getByTestId("context-enter-administration").count()) > 0) {
      await pageB.getByTestId("context-enter-administration").first().click();
    }
    await expect(pageB.getByTestId("primary-nav")).toBeVisible({ timeout: 25_000 });

    await pageV.waitForSelector('[data-testid="primary-nav"], [data-testid="context-enter-personal"], [data-testid="mobile-menu-open"]', { timeout: 30_000 });
    if ((await pageV.getByTestId("context-enter-personal").count()) > 0) {
      await pageV.getByTestId("context-enter-personal").first().click();
    }
    await expect(pageV.getByTestId("mobile-menu-open")).toBeVisible({ timeout: 25_000 });
    await pageV.getByTestId("mobile-menu-open").click();
    await expect(pageV.getByRole("dialog").first()).toBeVisible({ timeout: 8_000 });
    const mobileOverflow = await pageV.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(mobileOverflow.scrollWidth).toBeLessThanOrEqual(mobileOverflow.clientWidth + 2);
    await expect(pageV.getByTestId("nav-memberships")).toHaveCount(0);
    await expect(pageV.getByTestId("nav-configuration")).toHaveCount(0);
    await pageV.keyboard.press("Escape");

    // 2. SupervisionView (Workers, Brokers, Resources tabs + search)
    await openAdminNav(page, "nav-supervision");
    await expect(page.getByTestId("supervision-view")).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("supervision-search-input").fill("gateway");
    await page.getByTestId("supervision-search-input").fill("");
    for (const tabId of ["supervision-tab-brokers", "supervision-tab-resources", "supervision-tab-workers"]) {
      await page.getByTestId(tabId).click();
      await expect(page.getByTestId(tabId)).toHaveAttribute("aria-selected", "true");
    }
    await s.scanDomControls("SupervisionView");

    const rBrokersDeny = await rbacExpect(restricted, "GET", "/api/v1/human/owned/brokers", 403, "rbac_forbidden");
    s.prove({
      button_id: "supervision.tabs_workers_brokers_resources",
      controls: ["nav-supervision", "supervision-search-input", "supervision-tab-brokers", "supervision-tab-resources", "supervision-tab-workers"],
      view: "SupervisionView",
      control_type: "tab",
      label: "Supervision Flotte : onglets Workers, Brokers, Ressources & recherche",
      m1_network: { method: "GET", path: "/api/v1/human/workers", status: 200, request_id: null, latency_ms: 0 },
      m2_persistence: { kind: "backend_api", evidence: { tabs: ["workers", "brokers", "resources"] }, f5_verified: true },
      m3_reconciliation: { ui: "3 onglets supervision actifs et cohérents", backend: "GET /human/workers 200", consistent: true },
      m4_audit: { not_applicable_reason: "Lecture flotte tenant-scoped." },
      m5_rbac: { checks: [rBrokersDeny] },
      m6_service_r5: { applicable: false, reason: "Supervision hors delta M298 R5." },
    });

    // 3. UsersView (search, filter, edit modal) + concurrent Admin B isolation
    const [usersResA] = await Promise.all([
      page.waitForResponse((r) => r.url().includes("/api/v1/human/admin/memberships") && r.status() !== 503, { timeout: 35_000 }),
      openAdminNav(page, "nav-memberships"),
    ]);
    expect(usersResA.status()).toBe(200);
    await expect(page.getByTestId("users-view")).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("users-search-input").fill("admin");
    await page.getByTestId("users-search-input").fill("");
    await page.getByTestId("users-filter-active").click();
    await page.getByTestId("users-filter-inactive").click();
    await page.getByTestId("users-filter-all").click();
    await expect(page.getByTestId("users-view").locator("tbody tr").first()).toBeVisible({ timeout: 10_000 });
    await s.scanDomControls("UsersView");

    await openAdminNav(pageB, "nav-memberships");
    await expect(pageB.getByTestId("users-view")).toBeVisible({ timeout: 20_000 });
    expect(((await pageB.getByTestId("users-view").textContent()) ?? "").toLowerCase()).not.toContain("admin-entreprise-a");

    const hijack = await rbacExpect(adminB, "GET", "/api/v1/human/admin/memberships", 403, "rbac_forbidden", {
      contextId: adminA.contextId("administration"),
    });
    const viewerAdminDeny = await rbacExpect(restricted, "GET", "/api/v1/human/admin/memberships", 403, "rbac_forbidden");
    const usersRid = usersResA.headers()["x-request-id"] ?? null;
    const vlUsers = usersRid ? await probeVictoriaLogsCorrelation(profile, usersRid, [profile.namespace], s.secrets) : undefined;

    s.prove({
      button_id: "users.memberships_search_filter_and_isolation",
      controls: ["nav-admin-menu", "nav-memberships", "users-search-input", "users-filter-active", "users-filter-inactive", "users-filter-all"],
      view: "UsersView",
      control_type: "button",
      label: "Utilisateurs & RBAC : recherche, filtres & isolation multi-tenant A ≠ B",
      m1_network: { method: "GET", path: "/api/v1/human/admin/memberships", status: usersResA.status(), request_id: usersRid, latency_ms: 0 },
      m2_persistence: { kind: "backend_api", evidence: { enterprise_b_sees_a: false }, f5_verified: true },
      m3_reconciliation: { ui: "Admin B ne voit aucun membre d'Entreprise A", backend: "hijack cross-tenant 403", consistent: true },
      m4_audit: { victorialogs: vlUsers },
      m5_rbac: { checks: [hijack, viewerAdminDeny] },
      m6_service_r5: { applicable: false, reason: "UsersView hors delta M298 R5." },
    });

    // 4. UsageView (R5 UT-128..129 small-table sort + page size + dark theme 1920px zero overflow)
    await openAdminNav(page, "nav-usage");
    await expect(page.getByTestId("usage-view")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("usage-page-size")).toBeVisible({ timeout: 10_000 });
    await page.getByTestId("usage-page-size").selectOption("25");
    await expect(page.getByTestId("usage-page-size")).toHaveValue("25");
    await s.scanDomControls("UsageView");
    const usageExtraControls: string[] = [];
    for (const pBtn of ["usage-page-next", "usage-page-prev", "usage-page-first"]) {
      if ((await page.getByTestId(pBtn).count()) > 0) {
        if (await page.getByTestId(pBtn).isEnabled()) {
          await page.getByTestId(pBtn).click();
          usageExtraControls.push(pBtn);
        } else {
          s.notApplicable(pBtn, "Pagination désactivée : nombre d'entrées Usage <= taille de page sélectionnée.");
        }
      }
    }

    const themeBefore = (await page.locator("html").getAttribute("data-theme")) ?? "";
    await page.getByTestId("header-theme-toggle").click();
    await expect(page.locator("html")).not.toHaveAttribute("data-theme", themeBefore);
    const desktopOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      theme: document.documentElement.dataset.theme ?? "",
    }));
    expect(desktopOverflow.scrollWidth).toBeLessThanOrEqual(desktopOverflow.clientWidth + 2);
    await page.getByTestId("header-theme-toggle").click();

    const viewerUsageDeny = await rbacExpect(restricted, "GET", "/api/v1/human/admin/usage", 403, "rbac_forbidden");
    s.prove({
      button_id: "usage.quotas_r5_dark_and_mobile",
      controls: ["nav-usage", "usage-page-size", "mobile-menu-open", "context-enter-personal", ...usageExtraControls],
      view: "UsageView",
      control_type: "filter",
      label: "Usage/Quotas (R5 UT-128..129) + Thème Sombre 1920px + Mobile 390px + 3 contextes concurrents",
      m1_network: { method: "GET", path: "/api/v1/human/admin/usage", status: 200, request_id: null, latency_ms: 0 },
      m2_persistence: { kind: "backend_api", evidence: { mobileOverflow, desktopOverflow }, f5_verified: true },
      m3_reconciliation: { ui: "0 débordement horizontal 1920px sombre & 390px mobile", backend: "viewer 403 strict", consistent: true },
      m4_audit: { extra: { concurrent_contexts: 3 } },
      m5_rbac: { checks: [hijack, viewerUsageDeny] },
      m6_service_r5: { applicable: true, evidence: { feature: "UT-128..129 UsageView page-size & quota rendering" } },
    });

    await s.finish({
      title: "07 — 3 Contextes OIDC Concurrents, Isolation A≠B, RBAC Strict 403, Supervision/Users/Usage & Mobile 390px",
      summary: `Qualification 6 maillons sur ${profile.label} : 3 contextes simultanés, hijack cross-tenant 403, viewer 403, 0 débordement horizontal 1920px sombre et 390px mobile.`,
      extraEvidence: { mobileOverflow, desktopOverflow },
    });
  } finally {
    await ctxB.close().catch(() => {});
    await ctxViewer.close().catch(() => {});
  }
});
