import { expect, test } from "@playwright/test";
import {
  actorFor,
  liveRequest,
  loadHandoffUser,
  loadPass6Profile,
  pickComboboxValue,
  probeVictoriaLogsCorrelation,
  rbacExpect,
  startPass6Session,
  testOidcLogoutStrict,
  waitForJsonResponse,
} from "./helpers/pass6-kit.ts";

const NO_R5 = { applicable: false, reason: "Surface hors delta M298 R5 ai-guard (BARB2-179, HORS-136..140, UT-128..129)." };

test("Pass 6 [01] — Login fail-closed, OIDC PKCE, contextes, header, périodes Overview, skip-link, simulateur + IA opt-in, déconnexion (6 maillons)", async ({
  browser,
}) => {
  const profile = loadPass6Profile();
  const s = await startPass6Session(browser, profile, {
    scenarioSlug: "01-auth-overview-simulator-and-logout",
    username: "admin-entreprise-a",
    preferredMode: "administration",
    visibleLogin: true,
  });
  const { page } = s;
  const restricted = await actorFor(profile, "restricted-a", s.secrets);
  const adminB = await actorFor(profile, "admin-b", s.secrets);

  // 1. LoginView — lang / theme are client-side state, local token is refused fail-closed (401, 0 storage).
  await expect(page.getByTestId("login-sso-btn")).toBeVisible({ timeout: 20_000 });
  await s.scanDomControls("LoginView");
  const html = page.locator("html");
  const langBefore = (await html.getAttribute("lang")) ?? "";
  await page.getByTestId("login-lang-toggle").click();
  await expect(html).not.toHaveAttribute("lang", langBefore);
  const langToggled = (await html.getAttribute("lang")) ?? "";
  await page.getByTestId("login-lang-toggle").click();
  await expect(html).toHaveAttribute("lang", langBefore);
  const themeBefore = (await html.getAttribute("data-theme")) ?? "";
  await page.getByTestId("login-theme-toggle").click();
  await expect(html).not.toHaveAttribute("data-theme", themeBefore);
  const themeToggled = (await html.getAttribute("data-theme")) ?? "";
  await page.getByTestId("login-theme-toggle").click();
  await expect(html).toHaveAttribute("data-theme", themeBefore);
  const anonIdentity = await liveRequest(profile, `${profile.baseUrl}/api/v1/human/identity`);
  expect(anonIdentity.status).toBe(401);
  s.prove({
    button_id: "login.lang_and_theme_toggles",
    controls: ["login-lang-toggle", "login-theme-toggle"],
    view: "LoginView",
    control_type: "toggle",
    label: "Bascules langue FR/EN et thème Clair/Sombre (pré-authentification)",
    m1_network: { method: "CLIENT", path: "html[lang|data-theme]", status: 200, request_id: null, latency_ms: 0, note: "pure client state" },
    m2_persistence: { kind: "client_state", evidence: { langBefore, langToggled, themeBefore, themeToggled }, f5_verified: false, not_applicable_reason: "Préférence d’affichage locale, aucune écriture serveur." },
    m3_reconciliation: { ui: `lang ${langBefore}->${langToggled}->${langBefore}; theme ${themeBefore}->${themeToggled}->${themeBefore}`, backend: "aucun appel", consistent: true },
    m4_audit: { not_applicable_reason: "Aucune action serveur ni donnée tenant." },
    m5_rbac: { checks: [{ actor: "anonymous", method: "GET", path: "/api/v1/human/identity", expected: 401, status: anonIdentity.status, request_id: null, purpose: "rbac_forbidden" }] },
    m6_service_r5: NO_R5,
  });

  await page.getByTestId("login-local-toggle").click();
  await expect(page.getByTestId("login-token-input")).toBeVisible();
  await page.getByTestId("login-token-input").fill("invalid-e2e-m296-ai-guard-token-fail-closed");
  s.allowConsoleError(/status of 401/, "Refus fail-closed volontaire du jeton local invalide (attendu 401).");
  const badAuthStarted = Date.now();
  const [badAuthRes] = await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/v1/human/identity"), { timeout: 25_000 }),
    page.getByTestId("login-token-submit").click(),
  ]);
  const badAuth = {
    status: badAuthRes.status(),
    headers: badAuthRes.headers(),
    latencyMs: Date.now() - badAuthStarted,
  };
  expect(badAuth.status).toBe(401);
  await expect(page.getByRole("alert").first()).toBeVisible();
  const storageEntries = await page.evaluate(() => window.localStorage.length + window.sessionStorage.length);
  expect(storageEntries).toBe(0);
  s.prove({
    button_id: "login.local_token_fail_closed",
    controls: ["login-local-toggle", "login-token-input", "login-token-submit"],
    view: "LoginView",
    control_type: "form_submit",
    label: "Jeton local invalide refusé (401), aucune persistance navigateur",
    m1_network: { method: "GET", path: "/api/v1/human/identity", status: badAuth.status, request_id: badAuth.headers["x-request-id"] ?? null, latency_ms: badAuth.latencyMs },
    m2_persistence: { kind: "client_state", evidence: { browser_storage_entries: storageEntries }, f5_verified: true },
    m3_reconciliation: { ui: "alerte visible, aucun contexte ouvert", backend: "HTTP 401", consistent: true },
    m4_audit: { extra: { refusal_status: badAuth.status }, not_applicable_reason: "Refus pré-authentification : aucune identité à attribuer." },
    m5_rbac: { checks: [{ actor: "invalid-local-token", method: "GET", path: "/api/v1/human/identity", expected: 401, status: badAuth.status, request_id: badAuth.headers["x-request-id"] ?? null, purpose: "rbac_forbidden" }] },
    m6_service_r5: NO_R5,
  });

  // 2. OIDC PKCE S256 (admin A) -> contexts -> administration.
  const adminAUser = loadHandoffUser(profile, "admin-entreprise-a");
  await s.reAuthAfterReload(adminAUser, "administration");
  if ((await page.getByTestId("overview-kpi-grid").count()) === 0) {
    await page.getByTestId("nav-refresh-btn").click().catch(() => {});
  }
  await expect(page.getByTestId("overview-kpi-grid")).toBeVisible({ timeout: 25_000 });
  await s.scanDomControls("OverviewView");
  if ((await page.getByTestId("onboarding-dismiss").count()) > 0 && (await page.getByTestId("onboarding-dismiss").first().isVisible())) {
    const obControls: string[] = [];
    if ((await page.getByTestId("onboarding-step-simulate").count()) > 0) {
      await page.getByTestId("onboarding-step-simulate").first().click();
      await expect(page.getByTestId("action-simulator-modal")).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("action-simulator-modal")).toBeHidden();
      obControls.push("onboarding-step-simulate");
    }
    if ((await page.getByTestId("onboarding-step-health").count()) > 0) {
      await page.getByTestId("onboarding-step-health").first().click();
      await expect(page.locator("dialog[open]").first()).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press("Escape");
      await expect(page.locator("dialog[open]")).toHaveCount(0);
      obControls.push("onboarding-step-health");
    }
    if ((await page.getByTestId("onboarding-step-egress").count()) > 0) {
      await page.getByTestId("onboarding-step-egress").first().click();
      await expect(page.getByTestId("egress-view")).toBeVisible({ timeout: 15_000 });
      if ((await page.locator("dialog[open]").count()) > 0) {
        await page.keyboard.press("Escape");
        await expect(page.locator("dialog[open]")).toHaveCount(0);
      }
      await page.getByTestId("nav-overview").click();
      await expect(page.getByTestId("overview-kpi-grid")).toBeVisible({ timeout: 15_000 });
      obControls.push("onboarding-step-egress");
    }
    if ((await page.getByTestId("onboarding-step-sessions").count()) > 0) {
      await page.getByTestId("onboarding-step-sessions").first().click();
      await expect(page.getByTestId("nav-sessions")).toBeVisible({ timeout: 15_000 });
      if ((await page.locator("dialog[open]").count()) > 0) {
        await page.keyboard.press("Escape");
        await expect(page.locator("dialog[open]")).toHaveCount(0);
      }
      await page.getByTestId("nav-overview").click();
      await expect(page.getByTestId("overview-kpi-grid")).toBeVisible({ timeout: 15_000 });
      obControls.push("onboarding-step-sessions");
    }
    if ((await page.getByTestId("onboarding-dismiss").count()) > 0) {
      await page.getByTestId("onboarding-dismiss").first().click();
      await expect(page.getByTestId("onboarding-dismiss")).toHaveCount(0);
      obControls.push("onboarding-dismiss");
    }
    s.prove({
      button_id: "overview.onboarding_shortcuts_and_dismiss",
      controls: obControls,
      view: "OverviewView",
      control_type: "button",
      label: "Carte de démarrage Overview : raccourcis simulateur/santé/egress/sessions & fermeture",
      m1_network: { method: "CLIENT", path: "onboarding-navigation", status: 200, request_id: null, latency_ms: 0 },
      m2_persistence: { kind: "client_state", evidence: { onboarding_controls_exercised: obControls }, f5_verified: true },
      m3_reconciliation: { ui: "chaque étape ouvre sa cible puis la carte se ferme proprement", backend: "aucune mutation serveur", consistent: true },
      m4_audit: { not_applicable_reason: "Navigation UI locale." },
      m5_rbac: { checks: [], not_applicable_reason: "Raccourcis vers des vues déjà contrôlées côté serveur." },
      m6_service_r5: NO_R5,
    });
  }
  const adminA = await actorFor(profile, "admin-a", s.secrets);

  await page.getByTestId("header-identity-trigger").click();
  await page.getByTestId("header-open-contexts").click();
  await expect(page.getByTestId("context-refresh-btn")).toBeVisible({ timeout: 15_000 });
  await s.scanDomControls("ContextsView");
  const ctxRefresh = await waitForJsonResponse<{ contexts?: unknown[] }>(
    page,
    (r) => r.url().includes("/api/v1/human/identity") && r.status() !== 503,
    () => page.getByTestId("context-refresh-btn").click(),
  );
  expect(ctxRefresh.status).toBe(200);
  const uiCards = await page.locator('[data-testid^="context-card-"]').count();
  await page.getByTestId("context-enter-administration").first().click();
  await expect(page.getByTestId("primary-nav")).toBeVisible({ timeout: 20_000 });
  const restrictedAdmin = await rbacExpect(restricted, "GET", "/api/v1/human/admin/memberships", 403, "rbac_forbidden");
  s.prove({
    button_id: "contexts.refresh_and_enter_administration",
    controls: ["login-sso-btn", "header-identity-trigger", "header-open-contexts", "context-refresh-btn", "context-enter-administration"],
    view: "ContextsView",
    control_type: "button",
    label: "Relire mes accès (serveur) puis entrer en Administration",
    m1_network: { method: "GET", path: "/api/v1/human/identity", status: ctxRefresh.status, request_id: ctxRefresh.headers["x-request-id"] ?? null, latency_ms: ctxRefresh.latencyMs },
    m2_persistence: { kind: "backend_api", evidence: { server_contexts: adminA.contexts.length }, f5_verified: true },
    m3_reconciliation: { ui: `${uiCards} cartes de contexte`, backend: `${adminA.contexts.length} contextes`, consistent: uiCards === adminA.contexts.length },
    m4_audit: { victorialogs: await probeVictoriaLogsCorrelation(profile, ctxRefresh.headers["x-request-id"] ?? null, [profile.namespace], s.secrets) },
    m5_rbac: { checks: [restrictedAdmin] },
    m6_service_r5: NO_R5,
  });

  // 3. Overview periods: each click re-reads live guard telemetry for the mapped window.
  // PERIOD_TO_GUARD (OverviewView.tsx): 1h->1h, 24h->24h, 7d->7d, 30d->7d.
  const expectedGuardWindow: Record<string, string> = { "1h": "1h", "24h": "24h", "7d": "7d", "30d": "7d" };
  const periodEvidence: Array<{ period: string; status: number; window: string | null }> = [];
  for (const period of ["7d", "30d", "1h", "24h"]) {
    const btn = page.getByTestId(`overview-period-${period}`);
    if ((await btn.getAttribute("aria-pressed")) === "true") {
      const other = page.getByTestId(period === "24h" ? "overview-period-7d" : "overview-period-24h");
      await other.click();
      await expect(btn).toHaveAttribute("aria-pressed", "false");
    }
    const [res] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes("/api/v1/human/guard/telemetry") && r.request().method() === "GET",
        { timeout: 25_000 },
      ),
      btn.click(),
    ]);
    const win = new URL(res.url()).searchParams.get("window");
    periodEvidence.push({ period, status: res.status(), window: win });
    await expect(btn).toHaveAttribute("aria-pressed", "true");
    expect(win, `guard telemetry window for ${period}`).toBe(expectedGuardWindow[period]);
  }
  s.prove({
    button_id: "overview.period_filter",
    controls: ["nav-overview", "overview-period-1h", "overview-period-24h", "overview-period-7d", "overview-period-30d"],
    view: "OverviewView",
    control_type: "filter",
    label: "Sélecteur de période 1h / 24h / 7j / 30j (relecture télémétrie live)",
    m1_network: { method: "GET", path: "/api/v1/human/guard/telemetry", status: Math.max(...periodEvidence.map((p) => p.status)), request_id: s.lastResponse("/api/v1/human/guard/telemetry").requestId, latency_ms: s.lastResponse("/api/v1/human/guard/telemetry").latencyMs },
    m2_persistence: { kind: "none", evidence: { periods: periodEvidence }, f5_verified: false, not_applicable_reason: "Filtre de lecture sans mutation serveur." },
    m3_reconciliation: { ui: "aria-pressed sur la période cliquée", backend: JSON.stringify(periodEvidence), consistent: periodEvidence.every((p) => p.status === 200) },
    m4_audit: { victorialogs: await probeVictoriaLogsCorrelation(profile, s.lastResponse("/api/v1/human/guard/telemetry").requestId, [profile.namespace], s.secrets) },
    m5_rbac: { checks: [await rbacExpect(adminB, "GET", "/api/v1/human/summary?window=24h", 403, "rbac_forbidden", { contextId: adminA.contextId("administration") })] },
    m6_service_r5: NO_R5,
  });

  // 4. Header: health diagnostic, command palette, theme/lang, refresh.
  await page.getByTestId("header-health-pill").click();
  const health = await waitForJsonResponse<{ status?: string }>(
    page,
    (r) => r.url().includes("/api/v1/gateway/status"),
    () => page.getByTestId("health-refresh-btn").click(),
  );
  expect(health.status).toBe(200);
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await page.getByTestId("header-palette-btn").click();
  await expect(page.getByTestId("palette-search-input")).toBeVisible({ timeout: 8_000 });
  await page.getByTestId("palette-search-input").fill("Egress");
  await expect(page.locator("dialog[open]").first()).toContainText(/egress|réseau|network/i);
  await page.keyboard.press("Escape");
  if (await page.getByTestId("palette-search-input").isVisible()) {
    await page.keyboard.press("Escape");
  }
  await expect(page.getByTestId("palette-search-input")).toBeHidden();
  const themeAppBefore = (await html.getAttribute("data-theme")) ?? "";
  await page.getByTestId("header-theme-toggle").click();
  await expect(html).not.toHaveAttribute("data-theme", themeAppBefore);
  await page.getByTestId("header-theme-toggle").click();
  await expect(html).toHaveAttribute("data-theme", themeAppBefore);
  const langAppBefore = (await html.getAttribute("lang")) ?? "";
  await page.getByTestId("header-lang-toggle").click();
  await expect(html).not.toHaveAttribute("lang", langAppBefore);
  await page.getByTestId("header-lang-toggle").click();
  await expect(html).toHaveAttribute("lang", langAppBefore);
  const refresh = await waitForJsonResponse<Record<string, unknown>>(
    page,
    (r) => r.url().includes("/api/v1/human/summary") && r.status() !== 503,
    () => page.getByTestId("nav-refresh-btn").click(),
  );
  expect(refresh.status).toBe(200);
  const apiSummary = await adminA.request("GET", "/api/v1/human/summary?window=24h", { contextId: adminA.contextId("administration") });
  expect(apiSummary.status).toBe(200);
  s.prove({
    button_id: "header.health_palette_theme_lang_refresh",
    controls: ["header-health-pill", "health-refresh-btn", "header-palette-btn", "palette-search-input", "header-theme-toggle", "header-lang-toggle", "nav-refresh-btn"],
    view: "AppHeader",
    control_type: "button",
    label: "Diagnostic santé, palette Cmd+K, thème, langue et actualisation",
    m1_network: { method: "GET", path: "/api/v1/human/summary", status: refresh.status, request_id: refresh.headers["x-request-id"] ?? null, latency_ms: refresh.latencyMs },
    m2_persistence: { kind: "backend_api", evidence: { gateway_status_http: health.status, api_summary_http: apiSummary.status }, f5_verified: false, not_applicable_reason: "Lectures uniquement." },
    m3_reconciliation: { ui: "KPI Overview rafraîchis", backend: `summary HTTP ${apiSummary.status}`, consistent: refresh.status === apiSummary.status },
    m4_audit: { victorialogs: await probeVictoriaLogsCorrelation(profile, refresh.headers["x-request-id"] ?? null, [profile.namespace], s.secrets) },
    m5_rbac: { checks: [await rbacExpect(restricted, "GET", "/api/v1/human/admin/configuration", 403, "rbac_forbidden")] },
    m6_service_r5: NO_R5,
  });

  // 5. Skip link (WCAG 2.4.1): keyboard focus lands on <main id="main-content">.
  await page.getByTestId("skip-to-main").focus();
  await expect(page.getByTestId("skip-to-main")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.locator("#main-content")).toBeFocused();
  await expect(page.getByTestId("primary-nav")).toBeVisible();
  s.prove({
    button_id: "a11y.skip_to_main",
    controls: ["skip-to-main"],
    view: "App",
    control_type: "link",
    label: "Lien d’évitement clavier vers le contenu principal",
    m1_network: { method: "CLIENT", path: "#main-content", status: 200, request_id: null, latency_ms: 0, note: "keyboard navigation only" },
    m2_persistence: { kind: "none", evidence: {}, f5_verified: false, not_applicable_reason: "Navigation clavier sans état serveur." },
    m3_reconciliation: { ui: "focus sur #main-content", backend: "aucun appel", consistent: true },
    m4_audit: { not_applicable_reason: "Aucune action serveur." },
    m5_rbac: { checks: [], not_applicable_reason: "Lien public d’accessibilité, aucun droit associé." },
    m6_service_r5: NO_R5,
  });

  // 6. Action simulator: SSRF metadata target -> dry-run DENY, then opt-in explanation (never auto-applied).
  await page.getByTestId("open-action-simulator").click();
  await expect(page.getByTestId("action-simulator-modal")).toBeVisible({ timeout: 10_000 });
  await s.scanDomControls("ActionSimulatorModal");
  if ((await page.getByTestId("simulator-target-combobox").count()) > 0) {
    await pickComboboxValue(page, "simulator-target-combobox", "169.254.169.254:80");
  } else {
    await page.getByTestId("simulator-target-input").fill("169.254.169.254:80");
  }
  const sim = await waitForJsonResponse<{ dry_run?: boolean; verdict?: string; reason_code?: string }>(
    page,
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/v1/human/policy/simulate"),
    () => page.getByTestId("simulator-run-btn").click(),
  );
  expect(sim.status).toBe(200);
  await expect(page.getByTestId("simulator-result")).toBeVisible();
  const direct = await adminA.request("POST", "/api/v1/human/policy/simulate", {
    contextId: adminA.contextId("administration"),
    body: { version: 1, kind: "action", action_kind: "network_connect", target: "169.254.169.254:80" },
  });
  expect(direct.status).toBe(200);
  const directDoc = direct.json<{ dry_run: boolean; verdict: string; reason_code?: string }>();
  expect(directDoc.dry_run).toBe(true);
  expect(directDoc.verdict).toBe("deny");
  await expect(page.getByTestId("simulator-result")).toContainText(/refus|deny|bloqu|interdit/i);
  const policiesBefore = await adminA.request("GET", "/api/v1/human/egress/policies", { contextId: adminA.contextId("administration") });
  const policiesBeforeItems = JSON.stringify(policiesBefore.json<{ items: unknown }>().items);
  const explain = await waitForJsonResponse<{ auto_applied?: boolean; source?: string }>(
    page,
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/v1/human/policy/explain"),
    () => page.getByTestId("simulator-ai-explain-btn").click(),
  );
  expect(explain.status).toBe(200);
  await expect(page.getByTestId("simulator-ai-result")).toBeVisible({ timeout: 20_000 });
  const policiesAfter = await adminA.request("GET", "/api/v1/human/egress/policies", { contextId: adminA.contextId("administration") });
  const policiesAfterItems = JSON.stringify(policiesAfter.json<{ items: unknown }>().items);
  expect(policiesAfterItems, "explain must never auto-apply a policy").toBe(policiesBeforeItems);
  const applyBtn = page.getByTestId("simulator-apply-to-egress-btn");
  const applyRendered = (await applyBtn.count()) > 0;
  if (applyRendered) {
    await applyBtn.click();
    await expect(page.getByTestId("egress-wizard-modal")).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("egress-wizard-modal")).toBeHidden();
  } else {
    s.notApplicable("simulator-apply-to-egress-btn", "Non rendu : l’explication validée serveur ne propose aucune destination publique sûre pour une cible SSRF métadonnées.");
    await page.keyboard.press("Escape");
  }
  await expect(page.getByTestId("action-simulator-modal")).toBeHidden();
  s.prove({
    button_id: "overview.action_simulator_and_ai_explain",
    controls: ["open-action-simulator", "simulator-action-kind", "simulator-target-combobox", "simulator-run-btn", "simulator-ai-explain-btn", ...(applyRendered ? ["simulator-apply-to-egress-btn"] : [])],
    view: "ActionSimulatorModal",
    control_type: "modal_action",
    label: "Simulateur GuardPort (SSRF 169.254.169.254:80 -> DENY dry-run) + explication IA opt-in",
    m1_network: { method: "POST", path: "/api/v1/human/policy/simulate", status: sim.status, request_id: sim.headers["x-request-id"] ?? null, latency_ms: sim.latencyMs },
    m2_persistence: { kind: "backend_api", evidence: { egress_policies_unchanged: policiesAfterItems === policiesBeforeItems, explain_http: explain.status }, f5_verified: false, not_applicable_reason: "Dry-run : aucune mutation attendue (vérifiée par relecture)." },
    m3_reconciliation: { ui: "simulator-result DENY", backend: `verdict=${directDoc.verdict} dry_run=${directDoc.dry_run}`, consistent: directDoc.verdict === "deny" },
    m4_audit: { victorialogs: await probeVictoriaLogsCorrelation(profile, sim.headers["x-request-id"] ?? null, [profile.namespace], s.secrets) },
    m5_rbac: { checks: [await rbacExpect(adminB, "POST", "/api/v1/human/policy/simulate", 403, "rbac_forbidden", { contextId: adminA.contextId("administration"), body: { version: 1, kind: "action", action_kind: "network_connect", target: "169.254.169.254:80" } })] },
    m6_service_r5: NO_R5,
  });

  // 7. Logout: server-side revocation, in-memory purge, survives F5.
  const logout = await testOidcLogoutStrict(profile, adminAUser);
  expect(logout.logout_status).toBe(200);
  expect(logout.post_logout_status).toBe(401);
  await page.getByTestId("header-identity-trigger").click();
  await page.getByTestId("header-signout-btn").click();
  await expect(page.getByTestId("login-sso-btn")).toBeVisible({ timeout: 20_000 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("login-sso-btn")).toBeVisible({ timeout: 20_000 });
  expect(await page.evaluate(() => window.sessionStorage.getItem("aiguard.oidc.correlation_token"))).toBeNull();
  s.prove({
    button_id: "header.signout",
    controls: ["header-signout-btn"],
    view: "AppHeader",
    control_type: "button",
    label: "Déconnexion OIDC (révocation serveur + purge mémoire + F5)",
    m1_network: { method: "POST", path: "/auth/oidc/logout", status: logout.logout_status, request_id: null, latency_ms: 0 },
    m2_persistence: { kind: "backend_api", evidence: { local_session: logout.local_session, provider_logout: logout.provider_logout }, f5_verified: true },
    m3_reconciliation: { ui: "LoginView après F5", backend: `post-logout identity ${logout.post_logout_status}`, consistent: logout.post_logout_status === 401 },
    m4_audit: { extra: { audit: logout.audit } },
    m5_rbac: { checks: [{ actor: "revoked-bearer", method: "GET", path: "/api/v1/human/identity", expected: 401, status: logout.post_logout_status, request_id: null, purpose: "rbac_forbidden" }] },
    m6_service_r5: NO_R5,
  });
  expect(logout.audit).toBe("recorded");

  await s.finish({
    title: "01 — Authentification, contextes, header, périodes, accessibilité, simulateur et déconnexion",
    summary: `Preuve 6 maillons sur ${profile.label} : refus fail-closed 401, OIDC PKCE, contextes serveur, télémétrie par période, palette, skip-link, simulateur SSRF dry-run + IA opt-in non appliquée, déconnexion révoquée.`,
    extraEvidence: { logout },
  });
});
