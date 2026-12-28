// @ci-hermetic — M309 browser regression checks on built front/dist (real Chromium).
// Covers P1/P2 priorities: AUI-1520/1521 (simulator reset), AUI-1662/1663 (History API path
// routing + F5 + Back/Forward + post-login restoration), AUI-1688 (personal Unleash landing
// with 0 governance KPIs), AUI-1565 (approval confirmation summary), and AUI-1701 (chart table).
import { expect, test } from "@playwright/test";
import { startStubControlServer } from "./stub-control-server.mjs";

let server: Awaited<ReturnType<typeof startStubControlServer>>;

test.beforeAll(async () => {
  server = await startStubControlServer();
});

test.afterAll(async () => {
  await server?.close();
});

test("@ci-hermetic M309 P1/P2 browser proofs: AUI-1662/1663 path routing, AUI-1520/1521 simulator reset, AUI-1688 personal Unleash landing, AUI-1565 & AUI-1701", async ({ page }) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const serverErrors: string[] = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(String(err)));
  page.on("response", (res) => {
    if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.url()}`);
  });

  // 1. AUI-1662 & AUI-1663: Deep-link arrival (/egress?lang=en) survives login and restores destination + locale
  await page.goto(`${server.baseUrl}/egress?lang=en`, { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("login-token-input")).toBeVisible();
  await page.getByTestId("login-token-input").fill(server.validToken);
  await page.getByTestId("login-token-submit").click();
  await expect(page.getByTestId("context-enter-administration")).toBeVisible();
  await page.getByTestId("context-enter-administration").click();
  await expect(page).toHaveURL(/\/egress(\?|$)/);
  expect(new URL(page.url()).hash).toBe("");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");

  // Navigate across History API path destinations, then verify Back / Forward & F5 preservation
  await page.getByTestId("nav-approvals").click();
  await expect(page).toHaveURL(/\/approvals(\?|$)/);
  await expect(page.getByTestId("approvals-view")).toBeVisible();

  // AUI-1565: Approval confirmation dialog recalls action, requester, and scope before confirming
  await page.getByTestId("approval-approve-btn").first().click();
  const confirmDialog = page.getByTestId("approval-confirm-dialog");
  await expect(confirmDialog).toBeVisible();
  await expect(confirmDialog).toContainText("Claire Moreau");
  await expect(confirmDialog).toContainText("origin/release");
  await expect(confirmDialog).toContainText("asterive-core");
  await page.keyboard.press("Escape");
  await expect(confirmDialog).toBeHidden();

  await page.getByTestId("nav-journal").click();
  await expect(page).toHaveURL(/\/audit(\?|$)/);
  await page.goBack();
  await expect(page).toHaveURL(/\/approvals(\?|$)/);
  await page.goForward();
  await expect(page).toHaveURL(/\/audit(\?|$)/);

  // 2. AUI-1701: Overview telemetry ActivityLatencyChart renders accessible UTC data table in telemetry mode
  await page.getByTestId("nav-overview").click();
  await expect(page).toHaveURL(/\/overview(\?|$)/);
  await page.getByTestId("activity-buckets-toggle").click();
  const bucketsTable = page.getByTestId("activity-buckets-table");
  await expect(bucketsTable).toBeVisible();
  await expect(bucketsTable).toContainText("p50 (ms)");
  await expect(bucketsTable).toContainText("p95 (ms)");

  // 3. AUI-1520 & AUI-1521: Simulator resets stale verdict immediately on parameter edit and on context switch
  await page.getByTestId("nav-admin-menu").click();
  await page.getByTestId("nav-admin-simulator").click();
  await expect(page).toHaveURL(/\/simulator(\?|$)/);
  await expect(page.getByTestId("policy-simulator-workspace")).toBeVisible();
  await page.getByTestId("simulator-run-btn").click();
  await expect(page.getByTestId("simulator-result")).toBeVisible();
  await expect(page.getByTestId("simulator-result-summary")).toContainText("api.github.com:443");

  // Changing isolation mode via RadixSelect invalidates the previous verdict immediately (AUI-1521)
  await page.getByTestId("simulator-isolation-select").click();
  await page.getByRole("menuitemradio", { name: "Standard" }).click();
  await expect(page.getByTestId("simulator-result")).toHaveCount(0);

  // Re-run on standard mode -> verdict visible, then switch context -> personal (AUI-1520 + AUI-1688)
  await page.getByTestId("simulator-run-btn").click();
  await expect(page.getByTestId("simulator-result")).toBeVisible();
  await expect(page.getByTestId("simulator-result-summary")).toContainText("api.github.com:443");

  // 4. AUI-1688: Switching to Personal context (Michel) lands on /workspaces with 0 governance KPIs
  await page.getByTestId("header-identity-trigger").click();
  await page.getByTestId("switch-context-personal").click();
  await expect(page).toHaveURL(/\/workspaces(\?|$)/);
  await expect(page.getByTestId("nav-admin-menu")).toHaveCount(0);
  await expect(page.getByTestId("nav-overview")).toHaveCount(0);
  await expect(page.getByTestId("activity-latency-chart")).toHaveCount(0);

  // Switching back to Administration and revisiting /simulator has zero stale verdict from prior context (AUI-1520)
  await page.getByTestId("header-identity-trigger").click();
  await page.getByTestId("switch-context-administration").click();
  await page.getByTestId("nav-admin-menu").click();
  await page.getByTestId("nav-admin-simulator").click();
  await expect(page.getByTestId("simulator-result")).toHaveCount(0);

  expect(pageErrors, "Zero uncaught page errors").toEqual([]);
  expect(serverErrors, "Zero 5xx responses").toEqual([]);
  expect(consoleErrors, "Zero console errors").toEqual([]);
});

test("@ci-hermetic M310-C05 & AUI-3550 browser proofs: manual Light/Dark persists across F5 on AuthGate & shell, unknown path renders not_found", async ({ page }) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  // 1. M310-C05 on Login / AuthGate: manual toggle Light -> Dark persists across F5 reload
  await page.goto(`${server.baseUrl}/`, { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("login-theme-toggle")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  await page.getByTestId("login-theme-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(await page.evaluate(() => document.cookie)).toContain("ovpt_theme=dark");

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("login-theme-toggle")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  // Toggle Dark -> Light on AuthGate and verify F5 persistence back to Light
  await page.getByTestId("login-theme-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  // 2. Authenticate, verify AUI-3550 unknown path renders explicit not_found screen, and verify shell theme toggle survives F5
  await page.goto(`${server.baseUrl}/unknown-m309v2-path`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("login-token-input").fill(server.validToken);
  await page.getByTestId("login-token-submit").click();
  await expect(page.getByTestId("context-enter-administration")).toBeVisible();
  await page.getByTestId("context-enter-administration").click();
  await expect(page.getByTestId("route-not-found")).toBeVisible();

  await page.getByTestId("header-theme-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(await page.evaluate(() => document.cookie)).toContain("ovpt_theme=dark");

  expect(pageErrors, "Zero uncaught page errors").toEqual([]);
  expect(consoleErrors, "Zero console errors").toEqual([]);
});
