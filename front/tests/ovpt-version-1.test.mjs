import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  formatCopyableIdentity,
  formatReleaseTag,
  frontendIdentity,
  identityRowDiverges,
  identityRows,
  identitySummary,
  parseBuildStatus,
  parseProductVersion,
  readProductVersion,
  resolveEffectiveFrontend,
  shortRevisionTag,
} from "../src/build-identity.ts";
import { shallowView, textOf } from "./r2-view-harness.mjs";

const PKG = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const REV_A = "abcdef0123456789abcdef0123456789abcdef01";
const REV_B = "9999999999999999999999999999999999999999";

test("OVPT-VERSION-1: package.json uses valid 3-segment CalVer SemVer (never 1.0.0 / 0.1.0 / 0.0.1)", () => {
  assert.match(PKG.version, /^[0-9]{2}\.(0[1-9]|1[0-2])\.(0[1-9]|[12][0-9]|3[01])(\+[0-9]+)?$/);
  assert.notEqual(PKG.version, "1.0.0");
  assert.notEqual(PKG.version, "0.1.0");
  assert.notEqual(PKG.version, "0.0.1");
});

test("OVPT-VERSION-1: CalVer 4-segment versions, release tags, and /api/version parser", async () => {
  const gw = parseBuildStatus(
    {
      schema_version: 1,
      product: "ai-guard",
      version: "26.12.29.0",
      release: "v26.12.29.0",
      component: "gateway",
      build: { id: "sha-abcdef012345", revision: REV_A },
      deployment_mode: "kubernetes",
    },
    "gateway",
  );
  assert.equal(gw.version, "26.12.29.0");
  assert.equal(gw.release, "v26.12.29.0");

  // Leap-year date accepted, invalid Gregorian dates & mismatched release rejected fail-closed.
  assert.equal(
    parseBuildStatus(
      {
        schema_version: 1,
        product: "ai-guard",
        version: "28.02.29.0-rc.1",
        release: "v28.02.29.0-rc.1",
        component: "dashboard",
        build: { id: null, revision: null },
      },
      "dashboard",
    ).release,
    "v28.02.29.0-rc.1",
  );
  for (const [ver, rel] of [
    ["26.02.29.0", "v26.02.29.0"],
    ["26.04.31.0", "v26.04.31.0"],
    ["26.13.01.0", "v26.13.01.0"],
    ["26.12.29.0", "26.12.29.0"],
    ["26.12.29.0", "v26.12.29.1"],
    ["1.2.3.4", "v1.2.3.4"],
  ]) {
    assert.throws(() =>
      parseBuildStatus(
        {
          schema_version: 1,
          product: "ai-guard",
          version: ver,
          release: rel,
          component: "gateway",
          build: { id: null, revision: null },
        },
        "gateway",
      ),
    );
  }

  // frontendIdentity supports optional 5th releaseCandidate argument (with or without leading v).
  assert.deepEqual(frontendIdentity("26.12.29", "sha-abcdef012345", REV_A, "26.12.29", "v26.12.29.0"), {
    version: "26.12.29.0",
    release: "v26.12.29.0",
    build: { id: "sha-abcdef012345", revision: REV_A },
  });
  assert.deepEqual(frontendIdentity("26.12.29", undefined, undefined, undefined, "26.12.29.3"), {
    version: "26.12.29.3",
    release: "v26.12.29.3",
    build: { id: null, revision: null },
  });
  assert.deepEqual(frontendIdentity("26.12.29", undefined, undefined, undefined, "bad/release"), {
    version: "26.12.29",
    build: { id: null, revision: null },
  });

  // Helper formatting & short revision.
  assert.equal(formatReleaseTag("26.12.29.0"), "v26.12.29.0");
  assert.equal(formatReleaseTag("v26.12.29.0"), "v26.12.29.0");
  assert.equal(formatReleaseTag("26.12.29", "v26.12.29.0"), "v26.12.29.0");
  assert.equal(formatReleaseTag(null), null);
  assert.equal(shortRevisionTag(REV_A), "sha-abcdef012345");
  assert.equal(shortRevisionTag("short"), null);

  // parseProductVersion & readProductVersion (/api/version).
  const pv = parseProductVersion({
    product: "ai-guard",
    release: "v26.12.29.0",
    version: "26.12.29.0",
    revision: "abcdef012345",
  });
  assert.deepEqual(pv, {
    product: "ai-guard",
    release: "v26.12.29.0",
    version: "26.12.29.0",
    revision: "abcdef012345",
  });
  assert.equal(
    parseProductVersion({
      product: "ai-guard",
      release: "v26.12.29",
      version: "26.12.29",
      revision: "unknown",
    }).revision,
    "unknown",
  );
  for (const bad of [
    { product: "other", release: "v26.12.29.0", version: "26.12.29.0", revision: "abcdef012345" },
    { product: "ai-guard", release: "v26.12.29.1", version: "26.12.29.0", revision: "abcdef012345" },
    { product: "ai-guard", release: "v26.12.29.0", version: "26.12.29.0", revision: "secret-leak!" },
    { product: "ai-guard", release: "v26.12.29.0", version: "26.12.29.0", revision: "abcdef012345", extra: 1 },
  ]) {
    assert.throws(() => parseProductVersion(bad));
  }

  const readOk = await readProductVersion(async (path, opts) => {
    assert.equal(path, "/api/version");
    assert.equal(opts.cache, "no-store");
    return Response.json(pv);
  });
  assert.deepEqual(readOk, pv);
  assert.equal(await readProductVersion(async () => new Response(null, { status: 500 })), null);
  assert.equal(await readProductVersion(async () => { throw new Error("offline"); }), null);
  assert.equal(await readProductVersion(async () => Response.json({ invalid: true })), null);
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await readProductVersion(async () => Response.json(pv), 100, aborted.signal), null);
});

test("OVPT-VERSION-1: immutable SPA adopts runtime OVPT_RELEASE_TAG on matching commit and flags stale/partial deployments", () => {
  const bundle = frontendIdentity("26.12.29", "sha-abcdef012345", REV_A);
  const makeSvc = (component, version, release, id = "sha-abcdef012345", rev = REV_A) => ({
    kind: "available",
    identity: parseBuildStatus(
      {
        schema_version: 1,
        product: "ai-guard",
        version,
        release,
        component,
        build: { id, revision: rev },
      },
      component,
    ),
  });

  // 1. Immutable image built 26.12.29 promoted under OVPT_RELEASE_TAG=v26.12.30.0 (same SHA, zero rebuild).
  const promoted = {
    dashboard: makeSvc("dashboard", "26.12.30.0", "v26.12.30.0"),
    gateway: makeSvc("gateway", "26.12.30.0", "v26.12.30.0"),
  };
  const effective = resolveEffectiveFrontend(bundle, promoted);
  assert.equal(effective.version, "26.12.30.0");
  assert.equal(effective.release, "v26.12.30.0");
  assert.equal(identitySummary(bundle, promoted, "fr").mismatch, false);
  assert.equal(identitySummary(bundle, promoted, "fr").message, "Identités concordantes");
  const rows = identityRows(bundle, promoted, "fr");
  assert.deepEqual(rows.map((r) => r.release), ["v26.12.30.0", "v26.12.30.0", "v26.12.30.0"]);
  assert.equal(formatCopyableIdentity(bundle, promoted), "OVPT · AI-Guard v26.12.30.0 (sha-abcdef012345)");
  for (const row of rows) {
    assert.equal(identityRowDiverges(effective, rows, row), false);
  }

  // 2. Stale browser cache (old REV_A vs deployed REV_B) must NEVER silently adopt release.
  const stale = {
    dashboard: makeSvc("dashboard", "26.12.30.0", "v26.12.30.0", "sha-999999999999", REV_B),
    gateway: makeSvc("gateway", "26.12.30.0", "v26.12.30.0", "sha-999999999999", REV_B),
  };
  assert.equal(resolveEffectiveFrontend(bundle, stale).version, "26.12.29");
  assert.equal(identitySummary(bundle, stale, "fr").mismatch, true);

  // 3. Partial deployment (dashboard v26.12.30.0, gateway still v26.12.29.0) flags gateway divergent.
  const partial = {
    dashboard: makeSvc("dashboard", "26.12.30.0", "v26.12.30.0"),
    gateway: makeSvc("gateway", "26.12.29.0", "v26.12.29.0"),
  };
  assert.equal(identitySummary(bundle, partial, "en").mismatch, true);
  const partialRows = identityRows(bundle, partial, "en");
  assert.equal(identityRowDiverges(resolveEffectiveFrontend(bundle, partial), partialRows, partialRows[2]), true);
});

test("OVPT-VERSION-1: BuildIdentityPill and HealthStatusPill display Interface == Dashboard == Gateway == v26.12.29.0 with 1-click copy", async (t) => {
  globalThis.__AI_GUARD_FRONTEND_IDENTITY__ = frontendIdentity("26.12.29", "sha-abcdef012345", REV_A);
  t.after(() => { delete globalThis.__AI_GUARD_FRONTEND_IDENTITY__; });

  const copiedTexts = [];
  const prevClipboard = globalThis.navigator?.clipboard;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: async (text) => { copiedTexts.push(text); } } },
  });
  t.after(() => {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: prevClipboard ? { clipboard: prevClipboard } : {},
    });
  });

  t.mock.method(globalThis, "fetch", async (path) => {
    const gateway = path === "/api/v1/gateway/status";
    return Response.json({
      schema_version: 1,
      product: "ai-guard",
      version: "26.12.29.0",
      release: "v26.12.29.0",
      component: gateway ? "gateway" : "dashboard",
      deployment_mode: "kubernetes",
      build: { id: "sha-abcdef012345", revision: REV_A },
    });
  });

  const ui = shallowView("components/BuildIdentityPill", "BuildIdentityPill", {}, "fr");
  t.after(() => ui.close());
  ui.render();
  const nodes = await ui.settle();
  const releaseSpan = nodes.find((n) => n["data-testid"] === "build-identity-release");
  assert.equal(textOf(releaseSpan), "OVPT · AI-Guard v26.12.29.0");
  const fullText = textOf(nodes);
  assert.ok(!fullText.includes("1.0.0"), "1.0.0 must never appear");
  assert.ok(fullText.includes("v26.12.29.0") && fullText.includes("sha-abcdef012345"));
  for (const comp of ["frontend", "dashboard", "gateway"]) {
    const row = nodes.find((n) => n["data-component"] === comp);
    assert.equal(row["data-divergent"], "false", `${comp} must agree on v26.12.29.0`);
    assert.ok(textOf(row).includes("v26.12.29.0"));
  }

  // Trigger 1-click copy in dialog footer.
  const dialog = nodes.find((n) => n.title === "Identité des versions");
  const copyBtn = dialog.footer.props.children[0];
  assert.equal(copyBtn.props["data-testid"], "build-identity-copy-btn");
  await copyBtn.props.onClick();
  assert.deepEqual(copiedTexts, ["OVPT · AI-Guard v26.12.29.0 (sha-abcdef012345)"]);
});

test("FB-03: Vite-baked frontend release adopts runtime OVPT_RELEASE_TAG on identical Git SHA (zero false Divergent) and respects meta tag", () => {
  const revQa = "24c84f250ca6abcdef0123456789abcdef012345";
  const bakedBundle = frontendIdentity("26.12.29", "sha-24c84f250ca6", revQa, undefined, "v26.12.29");
  assert.equal(bakedBundle.release, "v26.12.29");

  const makeSvc = (component, version, release, id = "sha-24c84f250ca6", rev = revQa) => ({
    kind: "available",
    identity: parseBuildStatus(
      {
        schema_version: 1,
        product: "ai-guard",
        version,
        release,
        component,
        build: { id, revision: rev },
      },
      component,
    ),
  });

  // 1. Live QA scenario: baked v26.12.29 bundle served by runtime OVPT_RELEASE_TAG=v26.12.30.0 (same SHA).
  const qaState = {
    dashboard: makeSvc("dashboard", "26.12.30.0", "v26.12.30.0"),
    gateway: makeSvc("gateway", "26.12.30.0", "v26.12.30.0"),
  };
  const effective = resolveEffectiveFrontend(bakedBundle, qaState, null);
  assert.equal(effective.version, "26.12.30.0");
  assert.equal(effective.release, "v26.12.30.0");
  assert.equal(identitySummary(bakedBundle, qaState, "fr").mismatch, false);
  assert.equal(identitySummary(bakedBundle, qaState, "fr").message, "Identités concordantes");
  const rows = identityRows(bakedBundle, qaState, "fr");
  assert.deepEqual(rows.map((r) => r.release), ["v26.12.30.0", "v26.12.30.0", "v26.12.30.0"]);
  for (const row of rows) {
    assert.equal(identityRowDiverges(effective, rows, row), false);
  }

  // 2. Runtime <meta name="ovpt-release-tag"> adopted even while /api/v1/status is still loading.
  const loadingState = { dashboard: { kind: "loading" }, gateway: { kind: "loading" } };
  const fromMeta = resolveEffectiveFrontend(bakedBundle, loadingState, "v26.12.30.0");
  assert.equal(fromMeta.version, "26.12.30.0");
  assert.equal(fromMeta.release, "v26.12.30.0");

  // 3. Conflicting Git SHA MUST STILL flag Divergent even if <meta> matches.
  const driftState = {
    dashboard: makeSvc("dashboard", "26.12.30.0", "v26.12.30.0", "sha-999999999999", REV_B),
    gateway: makeSvc("gateway", "26.12.30.0", "v26.12.30.0", "sha-999999999999", REV_B),
  };
  assert.equal(resolveEffectiveFrontend(bakedBundle, driftState, "v26.12.30.0").version, "26.12.29");
  assert.equal(identitySummary(bakedBundle, driftState, "fr").mismatch, true);
});
