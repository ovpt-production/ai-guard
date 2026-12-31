// @ci-hermetic — M311 Phase 1 blocking browser proofs on built front/dist (real Chromium):
// - Chantier A: Design System v2.1 Direction 1 (Encre Noire #0F172A + Volt #E2FA66 Light / #0B0F14 + #E2FA66 Dark)
// - Chantier D: Full-width layout (mainInnerWidth / viewportWidth >= 0.78) at 1440x900 & 1920x1080,
//   0 horizontal overflow, /contexts t=0 onboarding -> create & open Unleash, populated 1-click shortcut
// - Chantier E: Direct confined Unleash handoff (/workspaces?launch=unleash & /launch/unleash),
//   pre-auth returnTo preservation, 0 manual clicks post-auth, transient error retry recovery.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { startStubControlServer } from "./stub-control-server.mjs";

const CAPTURE_DIR = process.env.M311_CAPTURE_DIR || "";

async function maybeCapture(page: Page, filename: string) {
  if (!CAPTURE_DIR) return;
  mkdirSync(CAPTURE_DIR, { recursive: true });
  await page.screenshot({ path: join(CAPTURE_DIR, filename), fullPage: false });
}

async function setTheme(page: Page, mode: "light" | "dark") {
  const current = await page.locator("html").getAttribute("data-theme");
  if (current === mode) return;
  const headerToggle = page.getByTestId("header-theme-toggle");
  const loginToggle = page.getByTestId("login-theme-toggle");
  if ((await headerToggle.count()) > 0 && (await headerToggle.isVisible())) {
    await headerToggle.click();
  } else if ((await loginToggle.count()) > 0 && (await loginToggle.isVisible())) {
    await loginToggle.click();
  }
  await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
  // Wait for 150ms CSS color transitions (`transition-colors`) to finish before asserting computed colors / capturing PNGs.
  await page.waitForTimeout(260);
}

interface LayoutMetrics {
  viewportWidth: number;
  scrollWidth: number;
  clientWidth: number;
  mainWidth: number;
  contentWidth: number;
  mainRatio: number;
  contentRatio: number;
  headerOverflow: boolean;
  overlappingGridCards: number;
}

async function measureFullWidth(page: Page, label: string): Promise<LayoutMetrics> {
  const m = await page.evaluate(() => {
    const viewportWidth = window.innerWidth;
    const scrollWidth = document.documentElement.scrollWidth;
    const clientWidth = document.documentElement.clientWidth;
    const main = document.querySelector<HTMLElement>("[data-testid='app-main']");
    const mainRect = main ? main.getBoundingClientRect() : null;
    const mainStyle = main ? window.getComputedStyle(main) : null;
    const padL = mainStyle ? parseFloat(mainStyle.paddingLeft || "0") : 0;
    const padR = mainStyle ? parseFloat(mainStyle.paddingRight || "0") : 0;
    const mainInnerWidth = mainRect ? Math.max(0, mainRect.width - padL - padR) : 0;

    // Measure the primary rendered view container inside main-content so narrow inner max-w-xl/3xl regressions are caught too.
    const viewRoot =
      main?.querySelector<HTMLElement>(
        "[data-testid='user-workspaces-view'], [data-testid='contexts-empty-onboarding'], [data-testid='overview-kpi-grid'], [data-testid='personal-sessions-panel']",
      ) ?? main?.firstElementChild?.firstElementChild as HTMLElement | null;
    const contentWidth = viewRoot ? viewRoot.getBoundingClientRect().width : mainInnerWidth;

    const header = document.querySelector<HTMLElement>("[data-testid='app-header']");
    const headerOverflow = header ? header.scrollWidth > header.clientWidth + 1 : false;

    // Check direct grid siblings inside main for horizontal/vertical overlap
    let overlappingGridCards = 0;
    if (main) {
      const grids = main.querySelectorAll<HTMLElement>(".grid");
      for (const grid of grids) {
        const items = Array.from(grid.children).filter(
          (el): el is HTMLElement => el instanceof HTMLElement && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0,
        );
        for (let i = 0; i < items.length; i += 1) {
          const a = items[i]!.getBoundingClientRect();
          for (let j = i + 1; j < items.length; j += 1) {
            const b = items[j]!.getBoundingClientRect();
            const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            if (overlapX > 2 && overlapY > 2) {
              overlappingGridCards += 1;
            }
          }
        }
      }
    }

    return {
      viewportWidth,
      scrollWidth,
      clientWidth,
      mainWidth: mainInnerWidth,
      contentWidth,
      mainRatio: viewportWidth > 0 ? mainInnerWidth / viewportWidth : 0,
      contentRatio: viewportWidth > 0 ? contentWidth / viewportWidth : 0,
      headerOverflow,
      overlappingGridCards,
    };
  });

  expect(
    m.scrollWidth,
    `${label}: zero horizontal overflow (scrollWidth=${m.scrollWidth} > clientWidth=${m.clientWidth})`,
  ).toBeLessThanOrEqual(m.clientWidth);
  expect(m.headerOverflow, `${label}: zero header overflow`).toBe(false);
  expect(m.overlappingGridCards, `${label}: zero overlapping grid cards`).toBe(0);
  expect(
    m.mainRatio,
    `${label}: mainInnerWidth/viewportWidth=${m.mainRatio.toFixed(3)} must be >= 0.78`,
  ).toBeGreaterThanOrEqual(0.78);
  expect(
    m.contentRatio,
    `${label}: contentWidth/viewportWidth=${m.contentRatio.toFixed(3)} must be >= 0.78`,
  ).toBeGreaterThanOrEqual(0.78);

  return m;
}

async function assertVoltTokens(page: Page, mode: "light" | "dark", label: string) {
  const tokens = await page.evaluate(() => {
    const cs = window.getComputedStyle(document.documentElement);
    return {
      canvas: cs.getPropertyValue("--ovpt-canvas").trim().toLowerCase(),
      surface: cs.getPropertyValue("--ovpt-surface").trim().toLowerCase(),
      volt: cs.getPropertyValue("--ovpt-volt").trim().toLowerCase(),
      accent: cs.getPropertyValue("--ovpt-accent").trim().toLowerCase(),
      accentInk: cs.getPropertyValue("--ovpt-accent-ink").trim().toLowerCase(),
      link: cs.getPropertyValue("--ovpt-link").trim().toLowerCase(),
      textPrimary: cs.getPropertyValue("--ovpt-text-primary").trim().toLowerCase(),
    };
  });

  expect(tokens.volt, `${label}: --ovpt-volt must be #e2fa66`).toBe("#e2fa66");
  if (mode === "light") {
    expect(tokens.canvas, `${label}: Light canvas`).toBe("#f8fafc");
    expect(tokens.accent, `${label}: Light primary CTA Encre Noire #0f172a`).toBe("#0f172a");
    expect(tokens.accentInk, `${label}: Light CTA ink #ffffff`).toBe("#ffffff");
    expect(tokens.link, `${label}: Light accessible link #4d5e00 (never yellow on white)`).toBe("#4d5e00");
  } else {
    expect(tokens.canvas, `${label}: Dark canvas #0b0f14`).toBe("#0b0f14");
    expect(tokens.surface, `${label}: Dark surface #131a24`).toBe("#131a24");
    expect(tokens.accent, `${label}: Dark primary CTA Volt #e2fa66`).toBe("#e2fa66");
    expect(tokens.accentInk, `${label}: Dark CTA ink #090d16`).toBe("#090d16");
    expect(tokens.textPrimary, `${label}: Dark primary text #f8fafc`).toBe("#f8fafc");
  }

  // Also assert actual computed paint on rendered buttons / active nav so no white-on-white or mid-transition drift exists.
  const painted = await page.evaluate(() => {
    const activeNav = document.querySelector<HTMLElement>("nav [aria-current='page']");
    const signOut = document.querySelector<HTMLElement>("[data-testid='header-signout-btn']");
    return {
      activeNavColor: activeNav ? window.getComputedStyle(activeNav).color : null,
      signOutBg: signOut ? window.getComputedStyle(signOut).backgroundColor : null,
    };
  });
  if (painted.activeNavColor) {
    expect(
      painted.activeNavColor,
      `${label}: active nav ink matches Direction 1 (${mode})`,
    ).toBe(mode === "light" ? "rgb(15, 23, 42)" : "rgb(226, 250, 102)");
  }
  if (painted.signOutBg) {
    expect(
      painted.signOutBg,
      `${label}: header button surface matches theme (${mode})`,
    ).toBe(mode === "light" ? "rgb(255, 255, 255)" : "rgb(19, 26, 36)");
  }
}

test("@ci-hermetic M311 Chantier A+D: quantitative full-width >= 0.78 across 1440x900 & 1920x1080 (Light & Dark) on /overview, /workspaces?tab=sessions, /contexts (populated & empty)", async ({
  page,
}) => {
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

  const reportRows: Array<Record<string, unknown>> = [];

  // 1. Populated server: Login, /contexts (populated), /overview, /workspaces?tab=sessions, /workspaces (populated)
  const populated = await startStubControlServer({ emptyContexts: false, emptyWorkspaces: false });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${populated.baseUrl}/?lang=fr`, { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("login-token-input")).toBeVisible();
    await assertVoltTokens(page, "light", "login-light");
    await maybeCapture(page, "login-light-1440.png");
    await setTheme(page, "dark");
    await assertVoltTokens(page, "dark", "login-dark");
    await maybeCapture(page, "login-dark-1440.png");
    await setTheme(page, "light");

    await page.getByTestId("login-token-input").fill(populated.validToken);
    await page.getByTestId("login-token-submit").click();
    await expect(page.getByTestId("context-enter-administration")).toBeVisible();
    await expect(page.getByTestId("context-open-unleash-personal")).toBeVisible();

    // Measure /contexts populated across 1440 & 1920, Light & Dark
    for (const vp of [
      { width: 1440, height: 900, tag: "1440" },
      { width: 1920, height: 1080, tag: "1920" },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      for (const theme of ["light", "dark"] as const) {
        await setTheme(page, theme);
        await assertVoltTokens(page, theme, `contexts-populated-${theme}-${vp.tag}`);
        const m = await measureFullWidth(page, `contexts-populated-${theme}-${vp.tag}`);
        reportRows.push({ view: "/contexts (populated)", viewport: `${vp.width}x${vp.height}`, theme, ...m });
        await maybeCapture(page, `contexts-populated-${theme}-${vp.tag}.png`);
      }
    }

    // Enter Administration -> /overview
    await setTheme(page, "light");
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByTestId("context-enter-administration").click();
    await expect(page).toHaveURL(/\/overview(\?|$)/);
    await expect(page.getByTestId("overview-kpi-grid")).toBeVisible();

    for (const vp of [
      { width: 1440, height: 900, tag: "1440" },
      { width: 1920, height: 1080, tag: "1920" },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      for (const theme of ["light", "dark"] as const) {
        await setTheme(page, theme);
        await assertVoltTokens(page, theme, `overview-${theme}-${vp.tag}`);
        const m = await measureFullWidth(page, `overview-${theme}-${vp.tag}`);
        reportRows.push({ view: "/overview", viewport: `${vp.width}x${vp.height}`, theme, ...m });
        await maybeCapture(page, `overview-${theme}-${vp.tag}.png`);
      }
    }

    // Switch to Personal context -> /workspaces & /workspaces?tab=sessions
    await setTheme(page, "light");
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByTestId("header-identity-trigger").click();
    await page.getByTestId("switch-context-personal").click();
    await expect(page).toHaveURL(/\/workspaces(\?|$)/);
    await expect(page.getByTestId("user-workspaces-view")).toBeVisible();
    await expect(page.getByTestId("user-workspace-hero")).toBeVisible();

    for (const vp of [
      { width: 1440, height: 900, tag: "1440" },
      { width: 1920, height: 1080, tag: "1920" },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      for (const theme of ["light", "dark"] as const) {
        await setTheme(page, theme);
        const m = await measureFullWidth(page, `workspaces-populated-${theme}-${vp.tag}`);
        reportRows.push({ view: "/workspaces (populated)", viewport: `${vp.width}x${vp.height}`, theme, ...m });
        if (vp.tag === "1440") {
          await maybeCapture(page, `workspaces-populated-${theme}-${vp.tag}.png`);
        }
      }
    }

    // Switch to /workspaces?tab=sessions via tab button
    await setTheme(page, "light");
    await page.getByTestId("personal-tab-sessions").click();
    await expect(page).toHaveURL(/\/workspaces\?.*tab=sessions/);
    await expect(page.getByTestId("personal-sessions-panel")).toBeVisible();
    await expect(page.getByTestId("persistent-sessions-section")).toBeVisible();

    for (const vp of [
      { width: 1440, height: 900, tag: "1440" },
      { width: 1920, height: 1080, tag: "1920" },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      for (const theme of ["light", "dark"] as const) {
        await setTheme(page, theme);
        const m = await measureFullWidth(page, `workspaces-sessions-${theme}-${vp.tag}`);
        reportRows.push({ view: "/workspaces?tab=sessions", viewport: `${vp.width}x${vp.height}`, theme, ...m });
        await maybeCapture(page, `workspaces-sessions-${theme}-${vp.tag}.png`);
      }
    }
  } finally {
    await populated.close();
  }

  // 2. Empty workspaces (personal user with 0 workspaces) -> full-width onboarding card with Create & Open CTA
  const emptyWs = await startStubControlServer({ emptyContexts: false, emptyWorkspaces: true, personalOnly: true });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${emptyWs.baseUrl}/?lang=fr`, { waitUntil: "domcontentloaded" });
    await setTheme(page, "light");
    await page.getByTestId("login-token-input").fill(emptyWs.validToken);
    await page.getByTestId("login-token-submit").click();
    await expect(page).toHaveURL(/\/workspaces(\?|$)/);
    await expect(page.getByTestId("user-workspace-empty")).toBeVisible();
    await expect(page.getByTestId("workspace-create-open-unleash-btn")).toBeVisible();

    for (const vp of [
      { width: 1440, height: 900, tag: "1440" },
      { width: 1920, height: 1080, tag: "1920" },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      for (const theme of ["light", "dark"] as const) {
        await setTheme(page, theme);
        const m = await measureFullWidth(page, `workspaces-empty-${theme}-${vp.tag}`);
        reportRows.push({ view: "/workspaces (empty)", viewport: `${vp.width}x${vp.height}`, theme, ...m });
        if (vp.tag === "1440") {
          await maybeCapture(page, `workspaces-empty-${theme}-${vp.tag}.png`);
        }
      }
    }
  } finally {
    await emptyWs.close();
  }

  // 3. Empty contexts at t=0 -> full-width onboarding panel + 1-click Create & Open Unleash -> strict personal RBAC -> Unleash launch!
  const emptyCtx = await startStubControlServer({ emptyContexts: true, emptyWorkspaces: true });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${emptyCtx.baseUrl}/?lang=fr`, { waitUntil: "domcontentloaded" });
    await setTheme(page, "light");
    await page.getByTestId("login-token-input").fill(emptyCtx.validToken);
    await page.getByTestId("login-token-submit").click();
    await expect(page).toHaveURL(/\/contexts(\?|$)/);
    await expect(page.getByTestId("contexts-empty-onboarding")).toBeVisible();
    await expect(page.getByTestId("contexts-create-unleash-btn")).toBeVisible();

    for (const vp of [
      { width: 1440, height: 900, tag: "1440" },
      { width: 1920, height: 1080, tag: "1920" },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      for (const theme of ["light", "dark"] as const) {
        await setTheme(page, theme);
        const m = await measureFullWidth(page, `contexts-empty-${theme}-${vp.tag}`);
        reportRows.push({ view: "/contexts (t=0 empty)", viewport: `${vp.width}x${vp.height}`, theme, ...m });
        await maybeCapture(page, `contexts-empty-${theme}-${vp.tag}.png`);
      }
    }

    // Click primary CTA on /contexts t=0 -> bootstraps personal context ONLY (zero admin nav) -> provisions workspace -> redirects to Unleash launch stub!
    await setTheme(page, "light");
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByTestId("contexts-create-unleash-btn").click();
    await expect(page.getByTestId("stub-unleash-launch")).toBeVisible();
    expect(page.url()).toMatch(/\/ui-proxy\/workspaces\/[0-9a-f-]{36}\/_auth\/launch#ticket=stub-ui-ticket-/);
    expect(emptyCtx.state.bootstrapRequests).toBe(1);
    expect(emptyCtx.state.ensureWorkspaceRequests).toBe(1);
    expect(emptyCtx.state.uiTicketRequests).toBe(1);
    // Strict RBAC UX-25: only personal context was provisioned, zero admin context created
    expect(emptyCtx.state.contexts.every((c: { mode: string }) => c.mode === "personal")).toBe(true);
  } finally {
    await emptyCtx.close();
  }

  // Emit concise quantitative summary in test stdout for auditable reporting
  if (CAPTURE_DIR) {
    console.log("M311_LAYOUT_METRICS_JSON=" + JSON.stringify(reportRows));
  }

  expect(pageErrors, "Zero uncaught page errors").toEqual([]);
  expect(serverErrors, "Zero 5xx responses").toEqual([]);
  expect(consoleErrors, "Zero console errors").toEqual([]);
});

test("@ci-hermetic M311 Chantier E: direct confined Unleash handoff via /workspaces?launch=unleash & /launch/unleash (0 extra clicks, Volt transition, transient retry recovery)", async ({
  page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  // 1. /launch/unleash with BOTH admin + personal contexts & empty workspaces -> auto-selects personal, provisions workspace, opens Unleash with 0 manual clicks!
  const srv1 = await startStubControlServer({ emptyContexts: false, emptyWorkspaces: true });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${srv1.baseUrl}/launch/unleash?lang=fr`, { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("login-token-input")).toBeVisible();
    await page.getByTestId("login-token-input").fill(srv1.validToken);
    await page.getByTestId("login-token-submit").click();

    // 0 extra clicks after login -> lands directly on Unleash launch handoff stub!
    await expect(page.getByTestId("stub-unleash-launch")).toBeVisible();
    expect(page.url()).toMatch(/\/ui-proxy\/workspaces\/[0-9a-f-]{36}\/_auth\/launch#ticket=stub-ui-ticket-/);
    expect(srv1.state.ensureWorkspaceRequests).toBe(1);
    expect(srv1.state.uiTicketRequests).toBe(1);
  } finally {
    await srv1.close();
  }

  // 2. /workspaces?launch=unleash at t=0 (0 contexts, 0 workspaces) -> auto-bootstraps personal context, provisions workspace, opens Unleash with 0 manual clicks!
  const srv2 = await startStubControlServer({ emptyContexts: true, emptyWorkspaces: true });
  try {
    await page.goto(`${srv2.baseUrl}/workspaces?launch=unleash&lang=fr`, { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("login-token-input")).toBeVisible();
    await page.getByTestId("login-token-input").fill(srv2.validToken);
    await page.getByTestId("login-token-submit").click();

    await expect(page.getByTestId("stub-unleash-launch")).toBeVisible();
    expect(page.url()).toMatch(/\/ui-proxy\/workspaces\/[0-9a-f-]{36}\/_auth\/launch#ticket=stub-ui-ticket-/);
    expect(srv2.state.bootstrapRequests).toBe(1);
    expect(srv2.state.ensureWorkspaceRequests).toBe(1);
    expect(srv2.state.uiTicketRequests).toBe(1);
  } finally {
    await srv2.close();
  }

  // 3. Populated /contexts 1-click "Ouvrir dans Unleash" shortcut
  const srv3 = await startStubControlServer({ emptyContexts: false, emptyWorkspaces: false });
  try {
    await page.goto(`${srv3.baseUrl}/?lang=fr`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("login-token-input").fill(srv3.validToken);
    await page.getByTestId("login-token-submit").click();
    await expect(page.getByTestId("context-open-unleash-personal")).toBeVisible();
    await page.getByTestId("context-open-unleash-personal").click();
    await expect(page.getByTestId("stub-unleash-launch")).toBeVisible();
    expect(page.url()).toMatch(/\/ui-proxy\/workspaces\/[0-9a-f-]{36}\/_auth\/launch#ticket=stub-ui-ticket-/);
  } finally {
    await srv3.close();
  }

  // 4. Transient 503 during direct launch -> renders Volt transition view with Retry + Back to workspaces, Retry succeeds!
  const srv4 = await startStubControlServer({ emptyContexts: false, emptyWorkspaces: true, personalOnly: true });
  try {
    let failedOnce = false;
    await page.route("**/api/v1/human/persistent-workspaces", async (route) => {
      if (route.request().method() === "POST" && !failedOnce) {
        failedOnce = true;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "service_unavailable", message: "Pod PVC warming up.", retry_action: "retry" },
          }),
        });
        return;
      }
      await route.continue();
    });

    await page.goto(`${srv4.baseUrl}/launch/unleash?lang=fr`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("login-token-input").fill(srv4.validToken);
    await page.getByTestId("login-token-submit").click();

    await expect(page.getByTestId("workspace-launch-view")).toBeVisible();
    await expect(page.getByTestId("workspace-launch-error")).toBeVisible();
    await expect(page.getByTestId("workspace-launch-retry-btn")).toBeVisible();
    await expect(page.getByTestId("workspace-launch-back-btn")).toBeVisible();

    await maybeCapture(page, "launch-unleash-light-1440.png");
    await setTheme(page, "dark");
    await maybeCapture(page, "launch-unleash-dark-1440.png");
    await setTheme(page, "light");

    // Click Retry -> succeeds and redirects to Unleash launch handoff!
    await page.getByTestId("workspace-launch-retry-btn").click();
    await expect(page.getByTestId("stub-unleash-launch")).toBeVisible();
    expect(page.url()).toMatch(/\/ui-proxy\/workspaces\/[0-9a-f-]{36}\/_auth\/launch#ticket=stub-ui-ticket-/);
  } finally {
    await srv4.close();
  }

  expect(pageErrors, "Zero uncaught page errors").toEqual([]);
  const unexpectedConsoleErrors = consoleErrors.filter(
    (msg) => !msg.includes("status of 503 (Service Unavailable)"),
  );
  expect(unexpectedConsoleErrors, "Zero unexpected console errors").toEqual([]);
});
