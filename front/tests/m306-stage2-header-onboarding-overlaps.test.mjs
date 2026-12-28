// M306 Stage-2 surgical regression tests:
// 1. P1-NAV-1024-OVERLAP: HealthStatusPill hidden below xl (1280px) without hiding its NativeDialog,
//    compact lg nav/identity bounds, and mobile drawer health access.
// 2. P1-MOBILE-390-LOGO-OVERLAP: nav-refresh-btn hidden below sm when context is active,
//    mobile drawer refresh trigger, and compact <=130px mobile identity trigger.
// 3. P1-MOBILE-390-ONBOARDING-OVERLAP: OnboardingGuide stacks title above action buttons on < md.
// 4. P2-WORKSPACES-H1-FOCUS-OUTLINE: zero permanent blue outline on initial/mouse load while
//    preserving WCAG 2.2 AA :focus-visible keyboard outlines on route h1 headings.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { shallowView } from "./r2-view-harness.mjs";

const readSrc = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

test("P1-NAV-1024-OVERLAP: HealthStatusPill pill is hidden below xl without trapping its dialog, and lg header chrome fits cleanly", (t) => {
  globalThis.__AI_GUARD_FRONTEND_IDENTITY__ = {
    version: "1.0.0",
    build: { id: "fixture-m306", revision: "0".repeat(40) },
  };
  t.after(() => {
    delete globalThis.__AI_GUARD_FRONTEND_IDENTITY__;
  });
  const appSrc = readSrc("src/App.tsx");
  const headerBlock = appSrc.slice(appSrc.indexOf("<header "), appSrc.indexOf("</header>"));
  const drawerBlock = appSrc.slice(appSrc.indexOf('dataTestId="mobile-nav-drawer"'), appSrc.indexOf('id="main-content"'));
  const healthSrc = readSrc("src/components/HealthStatusPill.tsx");

  // Left container flexes cleanly with min-w-0 flex-1
  assert.ok(
    headerBlock.includes('<div className="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-1">'),
    "left header container must preserve min-w-0 flex-1",
  );

  // Compact lg nav button padding prevents collision at 1024px
  assert.ok(
    headerBlock.includes("px-1.5 xl:px-2 2xl:px-2.5"),
    "primary nav items must use compact lg horizontal padding",
  );

  // Identity trigger bounded at lg (150px) and xl (180px)
  assert.ok(
    headerBlock.includes("max-w-[130px] sm:max-w-[180px] lg:max-w-[150px] xl:max-w-[180px] 2xl:max-w-[260px]"),
    "header-identity-trigger must bound width cleanly across mobile, lg, xl, and 2xl",
  );

  // HealthStatusPill trigger button is wrapped in hidden xl:inline-flex shrink-0 while NativeDialog stays outside
  const pillUi = shallowView(
    "components/HealthStatusPill",
    "HealthStatusPill",
    { capabilities: null, openExternal: false },
    "fr",
  );
  t.after(() => pillUi.close());
  const pillNodes = pillUi.render();
  const wrapper = pillNodes.find(
    (n) => n.tag === "div" && typeof n.className === "string" && n.className.includes("hidden xl:inline-flex shrink-0"),
  );
  const pillBtn = pillNodes.find((n) => n["data-testid"] === "header-health-pill");
  const dialog = pillNodes.find((n) => n.dataTestId === "health-diagnostic-dialog");
  assert.ok(wrapper, "HealthStatusPill must wrap trigger button in hidden xl:inline-flex shrink-0");
  assert.ok(pillBtn, "header-health-pill trigger must render");
  assert.ok(!String(pillBtn.className).includes("md:inline-flex"), "header-health-pill must no longer appear at md/lg (768-1279px)");
  assert.ok(dialog, "health-diagnostic-dialog must remain mounted as a sibling outside display:none");

  const wrapperIdx = healthSrc.indexOf('<div className="hidden xl:inline-flex shrink-0">');
  const closeWrapperIdx = healthSrc.indexOf("</div>", wrapperIdx);
  const dialogIdx = healthSrc.indexOf("<NativeDialog", wrapperIdx);
  assert.ok(
    wrapperIdx >= 0 && closeWrapperIdx > wrapperIdx && dialogIdx > closeWrapperIdx,
    "NativeDialog must be rendered outside the hidden xl:inline-flex wrapper so it still opens below 1280px",
  );

  // Admin mobile drawer exposes service versions health diagnostic entry
  assert.ok(
    drawerBlock.includes('data-testid="mobile-health-btn"') && drawerBlock.includes("setHealthOpen(true)"),
    "mobile drawer must expose admin-gated service versions trigger",
  );
});

test("P1-MOBILE-390-LOGO-OVERLAP: nav-refresh-btn hides below sm when context is active and mobile drawer provides refresh", () => {
  const appSrc = readSrc("src/App.tsx");
  const refreshSection = appSrc.slice(
    appSrc.indexOf('data-testid="nav-refresh-btn"'),
    appSrc.indexOf('data-testid="header-palette-btn"'),
  );
  assert.ok(
    refreshSection.includes('min-h-[44px] min-w-[44px] h-11 w-11 shrink-0') &&
      refreshSection.includes('context ? "hidden sm:inline-flex" : "inline-flex"'),
    "nav-refresh-btn must hide below sm when context is active so it never overlaps the mobile brand logo",
  );

  const drawerBlock = appSrc.slice(appSrc.indexOf('dataTestId="mobile-nav-drawer"'), appSrc.indexOf('id="main-content"'));
  assert.ok(
    drawerBlock.includes('data-testid="mobile-refresh-btn"') && drawerBlock.includes("handleGlobalRefresh()"),
    "mobile drawer must expose an accessible Refresh action",
  );
});

test("P1-MOBILE-390-ONBOARDING-OVERLAP: OnboardingGuide stacks title and action buttons vertically on mobile (< md)", (t) => {
  for (const locale of ["fr", "en"]) {
    const ui = shallowView(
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
      locale,
    );
    t.after(() => ui.close());
    const nodes = ui.render();

    const headerRow = nodes.find(
      (n) =>
        n.tag === "div" &&
        typeof n.className === "string" &&
        n.className.includes("flex-col md:flex-row md:items-start md:justify-between gap-3"),
    );
    const titleBlock = nodes.find(
      (n) =>
        n.tag === "div" &&
        typeof n.className === "string" &&
        n.className.includes("w-full md:w-auto md:flex-1 min-w-0"),
    );
    const buttonsBlock = nodes.find(
      (n) =>
        n.tag === "div" &&
        typeof n.className === "string" &&
        n.className.includes("w-full md:w-auto flex flex-wrap items-center gap-2 shrink-0"),
    );
    assert.ok(headerRow, `OnboardingGuide (${locale}) header row must stack flex-col on mobile and md:flex-row on desktop`);
    assert.ok(titleBlock, `OnboardingGuide (${locale}) title block must take full width on mobile and md:flex-1 min-w-0 on desktop`);
    assert.ok(buttonsBlock, `OnboardingGuide (${locale}) buttons block must take w-full on mobile and wrap cleanly without overlapping title`);
  }
});

test("P2-WORKSPACES-H1-FOCUS-OUTLINE: headings suppress permanent initial/mouse focus outline while preserving keyboard focus-visible", () => {
  const appSrc = readSrc("src/App.tsx");
  const workspacesSrc = readSrc("src/views/WorkspacesView.tsx");
  const overviewSrc = readSrc("src/views/OverviewView.tsx");
  const appCss = readSrc("src/styles/app.css");

  // navigateRoute only schedules heading focus transfer on pushHistory user navigations (not initial OIDC/login landing)
  assert.ok(
    appSrc.includes("if (pushHistory && (routeRef.current.pathname !== pathname || routeRef.current.view !== nextView))"),
    "App.tsx must not steal focus onto h1 during automatic pushHistory:false initial landing",
  );

  // WorkspacesView personal & admin h1 headings declare focus:outline-none + focus-visible ring
  const wsH1Matches = workspacesSrc.match(/<h1\s+className="[^"]*"/g) ?? [];
  assert.equal(wsH1Matches.length, 2, "WorkspacesView renders both personal and admin h1 headings");
  for (const h1Tag of wsH1Matches) {
    assert.ok(
      h1Tag.includes("focus:outline-none") &&
        h1Tag.includes("focus-visible:outline-2") &&
        h1Tag.includes("focus-visible:outline-[var(--ovpt-focus)]"),
      `WorkspacesView h1 must use focus:outline-none + focus-visible outline, got: ${h1Tag}`,
    );
  }

  // OverviewView h1 also follows the same focus-visible convention
  assert.ok(
    overviewSrc.includes("focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"),
    "OverviewView h1 must use focus:outline-none + focus-visible outline",
  );

  // CSS layer enforces zero outline on programmatic/mouse :focus while keeping keyboard :focus-visible outline
  assert.ok(
    appCss.includes('#main-content h1[tabindex="-1"]:focus {\n  outline: none;\n}') &&
      appCss.includes('#main-content h1[tabindex="-1"]:focus-visible {\n  outline: 2px solid var(--ovpt-focus);'),
    "app.css must enforce focus:none + focus-visible outline on route-focused h1[tabindex=-1]",
  );
});
