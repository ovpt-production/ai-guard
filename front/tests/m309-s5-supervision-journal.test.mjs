import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { compileFunction } from "node:vm";
import ts from "typescript";
import {
  acquireSharedBuildIdentityStore,
  BuildIdentityAnnouncements,
  frontendIdentity,
  identityRows,
} from "../src/build-identity.ts";
import {
  eventActorLabel,
  formatAuditEventsCsv,
  formatAuditEventsMarkdown,
} from "../src/export-format.ts";
import { relativeTimeFormats } from "../src/human-display.ts";
import { parseHumanEvent } from "../src/human-model.ts";
import { consumePendingJournalScope, LIVE_RETRY_DELAYS, setPendingJournalScope } from "../src/journal-store.ts";
import { collect, localization, shallowView, textOf, makeTrends, trendsCtx } from "./r2-view-harness.mjs";
import { catalogue, context, event as baseEvent, principal, resource, uuid, secondUuid } from "./human-fixtures.mjs";

const _openUis = [];
afterEach(() => {
  while (_openUis.length) {
    const x = _openUis.pop();
    try { x.close(); } catch {}
  }
});
function _track(ui) {
  _openUis.push(ui);
  return ui;
}

const mkEv = (n, extra = {}) =>
  parseHumanEvent(
    {
      metadata: {
        ...baseEvent().metadata,
        id: "00000000-0000-4000-8000-" + String(n).padStart(12, "0"),
        ...extra,
      },
      content: null,
    },
    "metadata",
  );

const supCtx = {
  ...context(),
  operations: catalogue({
    workers_read: ["granted", "own_and_shared", "available"],
    brokers_read: ["granted", "own_and_shared", "available"],
    resources_read: ["granted", "own_and_shared", "available"],
    events_read_metadata: ["granted", "own_and_shared", "available"],
  }),
};

const supCtxWithConfig = {
  ...supCtx,
  operations: catalogue({
    workers_read: ["granted", "own_and_shared", "available"],
    brokers_read: ["granted", "own_and_shared", "available"],
    resources_read: ["granted", "own_and_shared", "available"],
    events_read_metadata: ["granted", "own_and_shared", "available"],
    configuration_read: ["granted", "own_and_shared", "available"],
  }),
};

function makeWorker(id, state = "running", runtimeKind = "docker", displayName = "Worker A") {
  return {
    worker_id: id,
    session_id: secondUuid,
    request_id: uuid,
    attempt_id: secondUuid,
    revision: "1",
    state,
    runtime_kind: runtimeKind,
    display_name: displayName,
    cpu_millis: 500,
    memory_bytes: "536870912",
    network: "none",
    observed_started_at: "2026-12-20T10:00:00Z",
    last_observation: { observed_at: "2026-12-20T10:01:00Z", oom_killed: false },
    allocation_inconsistent: false,
  };
}

function makeBroker(id, incarnationId = "inc-1", hbIncarnationId = "inc-1", receivedAt = "2026-12-20T10:00:00Z") {
  return {
    broker_id: id,
    incarnation_id: incarnationId,
    grant_revision: "1",
    heartbeat_revision: "2",
    state: "current",
    display_name: `Broker ${id.slice(0, 4)}`,
    not_after: "2099-01-01T00:00:00Z",
    authorities: [{ runtime_kind: "docker" }],
    last_heartbeat: receivedAt ? { incarnation_id: hbIncarnationId, received_at: receivedAt } : null,
  };
}

test("P1 AUI-1581: unknown actor is never attributed to Control system across row, drawer, CSV, and Markdown", async () => {
  const unknownActorEv = mkEv(1);
  delete unknownActorEv.metadata.actor_display_name;
  const knownActorEv = mkEv(2, { actor_display_name: "Alice Martin" });

  for (const locale of ["fr", "en"]) {
    const expectedUnknown = locale === "fr" ? "Acteur non renseigné" : "Actor not supplied";
    const forbiddenSystem = locale === "fr" ? "Système de contrôle" : "Control system";

    assert.equal(eventActorLabel(undefined, locale), expectedUnknown);
    assert.equal(eventActorLabel("   ", locale), expectedUnknown);
    assert.equal(eventActorLabel("Alice Martin", locale), "Alice Martin");

    const csv = formatAuditEventsCsv([unknownActorEv, knownActorEv], locale);
    assert.ok(csv.includes(expectedUnknown), `CSV (${locale}) must report unknown actor`);
    assert.ok(!csv.includes(forbiddenSystem), `CSV (${locale}) must never invent control system`);

    const md = formatAuditEventsMarkdown([unknownActorEv, knownActorEv], {
      locale,
      workspaceName: "Tenant A",
      exportedAtIso: "2026-12-21T10:00:00Z",
      loadedCount: 25,
      partialWindow: true,
    });
    assert.ok(md.includes(expectedUnknown), `Markdown (${locale}) must report unknown actor`);
    assert.ok(!md.includes(forbiddenSystem), `Markdown (${locale}) must never invent control system`);
    assert.ok(
      md.includes(locale === "fr" ? "Fenêtre partielle" : "Partial window"),
      `Markdown (${locale}) must declare partial export window (AUI-1576)`,
    );

    const mdComplete = formatAuditEventsMarkdown([unknownActorEv], {
      locale,
      workspaceName: "Tenant A",
      exportedAtIso: "2026-12-21T10:00:00Z",
      loadedCount: 1,
      partialWindow: false,
    });
    assert.ok(
      mdComplete.includes(locale === "fr" ? "Lignes chargées" : "Loaded rows"),
      `Markdown (${locale}) must declare loaded rows count when non-partial`,
    );

    const mdPartialNoLoaded = formatAuditEventsMarkdown([unknownActorEv], {
      locale,
      workspaceName: "Tenant A",
      exportedAtIso: "2026-12-21T10:00:00Z",
      partialWindow: true,
    });
    assert.ok(mdPartialNoLoaded.includes(locale === "fr" ? "Fenêtre partielle" : "Partial window"));

    const api = {
      readBudgetStopped: false,
      recentEvents: async () => ({
        items: [unknownActorEv, knownActorEv],
        next_cursor: "next-1",
        live_cursor: null,
        read_receipt: { request_id: "r1", audit_event_id: "a1", received_at: "2026-12-21T10:00:00Z" },
      }),
    };
    const ui = _track(shallowView("views/JournalView", "JournalView", { api, context: context(), refreshSignal: 0 }, locale));
    ui.render();
    let nodes = await ui.settle();

    // Row presentation (AUI-1579 memoized row preparation + AUI-1581 unknown actor parity)
    const actorNodes = nodes.filter((n) => n["data-testid"] === "journal-row-actor");
    assert.equal(actorNodes.length, 2, "JournalView must render 2 memoized row actors");
    assert.equal(textOf([actorNodes[0]]), expectedUnknown);
    assert.equal(textOf([actorNodes[1]]), "Alice Martin");
    const inspectBtns = nodes.filter((n) => n["data-testid"] === "journal-inspect-btn");
    assert.equal(inspectBtns.length, 2, "JournalView must render 2 inspect buttons");
    inspectBtns[0].onClick();
    nodes = ui.render();

    // Inspection drawer presentation
    const drawer = nodes.find((n) => n.dataTestId === "journal-inspection-drawer");
    assert.equal(drawer.summary.who, expectedUnknown, `Drawer (${locale}) must align with unknown actor label`);
    assert.notEqual(drawer.summary.who, forbiddenSystem, `Drawer (${locale}) must never attribute unknown actor to system`);
    // AUI-1582: reason must explicitly say no decision reason is supplied in metadata
    assert.ok(
      drawer.summary.reason.includes(locale === "fr" ? "Motif non fourni" : "Reason not supplied"),
      `AUI-1582 (${locale}): drawer reason must disclose missing justification`,
    );
    // AUI-1576: export dropdown scope note
    const scopeNote = nodes.find((n) => n["data-testid"] === "journal-export-scope");
    assert.ok(scopeNote, "AUI-1576: export dropdown must explain loaded/partial scope");
    assert.ok(textOf([scopeNote]).includes(locale === "fr" ? "Fenêtre partielle" : "Partial window"));
    ui.close();
  }
});

test("AUI-1573 & AUI-1574 & AUI-1575: JournalView caps transport retries at 6, distinguishes refused/exhausted/unavailable, and offers manual reconnect", async () => {
  // Case 1: no events_stream capability -> liveRefused
  const noStreamCtx = {
    ...context(),
    operations: catalogue({ events_read_metadata: ["granted", "own_and_shared", "available"] }),
  };
  const noStreamApi = {
    readBudgetStopped: false,
    recentEvents: async () => ({
      items: [mkEv(1)],
      next_cursor: null,
      live_cursor: null,
      read_receipt: { request_id: "r1", audit_event_id: "a1", received_at: "2026-12-21T10:00:00Z" },
    }),
  };
  const uiNoStream = _track(shallowView("views/JournalView", "JournalView", { api: noStreamApi, context: noStreamCtx, refreshSignal: 0 }, "fr"));
  uiNoStream.render();
  const nodesNoStream = await uiNoStream.settle();
  const badgeNoStream = textOf([nodesNoStream.find((n) => n["data-testid"] === "journal-live-badge")]);
  assert.ok(badgeNoStream.includes("Direct non autorisé"), `Expected liveRefused, got ${badgeNoStream}`);
  uiNoStream.close();

  // Case 2: transport retries exceed 6 attempts -> aborted, exhausted status + manual reconnect button
  const streamCtx = {
    ...context(),
    operations: catalogue({ events_stream: ["granted", "own_and_shared", "available"] }),
  };
  let emitStatus;
  let capturedSignals = [];
  let listenCalls = 0;
  const retryApi = {
    readBudgetStopped: false,
    recentEvents: async () => ({
      items: [mkEv(1)],
      next_cursor: null,
      live_cursor: "cur-start",
      read_receipt: { request_id: "r1", audit_event_id: "a1", received_at: "2026-12-21T10:00:00Z" },
    }),
    listen: (_opts, signal, _onBatch, onStatus) => {
      listenCalls += 1;
      capturedSignals.push(signal);
      emitStatus = onStatus;
      return new Promise(() => {});
    },
  };
  const uiRetry = _track(shallowView("views/JournalView", "JournalView", { api: retryApi, context: streamCtx, refreshSignal: 0 }, "fr"));
  uiRetry.render();
  await uiRetry.settle();
  assert.equal(listenCalls, 1);

  for (let i = 0; i < LIVE_RETRY_DELAYS.length + 1; i++) {
    emitStatus("retrying");
  }
  const nodesExhausted = uiRetry.render();
  assert.equal(capturedSignals[0].aborted, true, "AUI-1573: stream signal must abort once 6 transport retries are exhausted");
  const exhaustedBadge = textOf([nodesExhausted.find((n) => n["data-testid"] === "journal-live-badge")]);
  assert.ok(exhaustedBadge.includes("tentatives épuisées"), `Expected exhausted badge, got ${exhaustedBadge}`);
  const reconnectBtn = nodesExhausted.find((n) => n["data-testid"] === "journal-live-reconnect");
  assert.ok(reconnectBtn, "AUI-1574: manual reconnect button must be offered when retries are exhausted");

  reconnectBtn.onClick();
  uiRetry.render();
  assert.equal(listenCalls, 2, "AUI-1574: manual reconnect must reopen stream from last position");
  uiRetry.close();
});

test("AUI-1572, AUI-1578, AUI-3008, AUI-3017: JournalView trends scope notice, compact single-day rangeLabel, FR receipt labels, and >=44px mobile touch targets", async () => {
  const trends = makeTrends("1h", "2026-12-21T10:00:00Z", 3);
  const api = {
    readBudgetStopped: false,
    recentEvents: async () => ({
      items: [mkEv(1, { resource_display_name: "Session Alpha" })],
      next_cursor: null,
      live_cursor: null,
      read_receipt: { request_id: "r1", audit_event_id: "a1", received_at: "2026-12-21T10:00:00Z" },
    }),
    journalTrends: async () => trends,
  };
  const ui = _track(shallowView("views/JournalView", "JournalView", { api, context: trendsCtx, refreshSignal: 0 }, "fr"));
  ui.render();
  let nodes = await ui.settle();

  // AUI-3017: compact filter buttons must use min-h-11 sm:min-h-8
  const trendBtn = nodes.find((n) => n["data-testid"] === "journal-trend-1h");
  const filterBtn = nodes.find((n) => n["data-testid"] === "journal-filter-all");
  assert.ok(trendBtn.className.includes("min-h-11"), "AUI-3017: trend buttons must be >=44px on mobile");
  assert.ok(filterBtn.className.includes("min-h-11"), "AUI-3017: decision filter buttons must be >=44px on mobile");

  // AUI-3008: same-day round-minute bucket rangeLabel is compact (single date, no redundant .000 ms)
  const chart = nodes.find((n) => Array.isArray(n.points));
  assert.ok(chart.points.length > 0);
  assert.ok(!chart.points[0].rangeLabel.includes(".000"), `AUI-3008: compact rangeLabel should drop redundant .000 ms, got ${chart.points[0].rangeLabel}`);

  // AUI-1578: receipt labels in FR are translated
  const receiptBtn = nodes.find((n) => Array.isArray(n.entries) && n.entries.some((e) => e.value === "r1"));
  assert.ok(receiptBtn.entries.every((e) => !/Read receipt ID|Audit event ID/.test(e.label)));

  // AUI-1572: limiting to a resource displays scope note inside trends card
  const limitBtn = nodes.find((n) => n["data-testid"] === "journal-limit-btn");
  assert.ok(limitBtn, "journal-limit-btn must render");
  limitBtn.onClick();
  nodes = await ui.settle();
  const scopeNote = nodes.find((n) => n["data-testid"] === "journal-trends-scope-note");
  assert.ok(scopeNote, "AUI-1572: trends card must clarify general scope when list is limited to a resource");
  ui.close();
});

test("AUI-1625, AUI-1627, AUI-1628, AUI-1629: SupervisionView decoupled publication, freshness, multi-error preservation, and broker pagination", async () => {
  let resolveResources;
  const w1 = makeWorker("11111111-1111-4111-8111-111111111111", "running", "docker", "Alpha");
  const b1 = makeBroker("aaaa1111-1111-4111-8111-111111111111");
  const api = {
    readBudgetStopped: false,
    workers: async () => ({
      items: [w1],
      next_cursor: null,
      has_more: false,
      evaluated_at: "2026-12-21T10:05:00Z",
      runtime_inventory: "unknown",
      read_receipt: { request_id: "rw1", audit_event_id: "aw1", received_at: "2026-12-21T10:05:00Z" },
    }),
    brokers: async () => ({
      items: [b1],
      next_cursor: "b-cur-2",
      has_more: true,
      evaluated_at: "2026-12-21T10:06:00Z",
      read_receipt: { request_id: "rb1", audit_event_id: "ab1", received_at: "2026-12-21T10:06:00Z" },
    }),
    resources: () => new Promise((r) => { resolveResources = r; }),
  };

  const ui = _track(shallowView("views/SupervisionView", "SupervisionView", { api, context: supCtx, principal, refreshSignal: 0 }, "fr"));
  ui.render();
  await setImmediate();
  // AUI-1627: workers & brokers must already be published while resources is still pending!
  let nodes = ui.render();
  const workersFreshness = nodes.find((n) => n["data-testid"] === "supervision-freshness-workers");
  assert.ok(workersFreshness, "AUI-1627 & AUI-1625: workers tab must publish immediately with freshness bar while resources is pending");
  assert.ok(textOf([workersFreshness]).includes("Inventaire runtime inconnu"));

  // AUI-1629: broker partial window banner + load more button
  const brokerPartial = nodes.find((n) => n["data-testid"] === "supervision-brokers-partial");
  assert.ok(brokerPartial, "AUI-1629: partial broker window (has_more) must be surfaced");
  assert.ok(nodes.find((n) => n["data-testid"] === "supervision-more-brokers"), "AUI-1629: brokers pagination button must render");

  resolveResources({ items: [], next_cursor: null, has_more: false });
  await ui.settle();
  ui.close();

  // AUI-1628: two failing sources keep BOTH failure messages
  const multiErrApi = {
    readBudgetStopped: false,
    workers: async () => { throw new Error("Incident workers"); },
    brokers: async () => { throw new Error("Incident brokers"); },
    resources: async () => ({ items: [], next_cursor: null }),
  };
  const uiErr = _track(shallowView("views/SupervisionView", "SupervisionView", { api: multiErrApi, context: supCtx, principal, refreshSignal: 0 }, "fr"));
  uiErr.render();
  const errNodes = await uiErr.settle();
  const alertEl = errNodes.find((n) => n.role === "alert");
  const alertText = textOf([alertEl]);
  assert.ok(alertText.includes("Incident workers") && alertText.includes("Incident brokers"), `AUI-1628: both errors must be visible, got ${alertText}`);
  uiErr.close();
});

test("AUI-1631, AUI-1632, AUI-1633, AUI-1635, AUI-2900, AUI-2930..2937: SupervisionView guardrails, cadence, search, agreement, retry, budget", async () => {
  const longName = "Ressource-" + "x".repeat(120) + "-UNIQUE-END";
  const prevIncBroker = makeBroker("aaaa1111-1111-4111-8111-111111111111", "inc-new", "inc-old", "2026-12-20T09:00:00Z");
  const res1 = {
    ...resource("44444444-4444-4444-8444-444444444444"),
    display_name: longName,
    permissions: { metadata: true, content: false, export: true },
  };
  const w1 = makeWorker("11111111-1111-4111-8111-111111111111", "running", "docker", "Worker 1");

  const navigated = [];
  const api = {
    readBudgetStopped: false,
    workers: async () => ({ items: [], next_cursor: null }),
    brokers: async () => ({ items: [], next_cursor: null }),
    resources: async () => ({ items: [res1], next_cursor: null }),
  };

  // Without configuration_read: empty brokers must NOT offer Configuration button (AUI-1633)
  const uiEmpty = _track(
    shallowView(
      "views/SupervisionView",
      "SupervisionView",
      { api, context: supCtx, principal, refreshSignal: 0, onNavigate: (v) => navigated.push(v) },
      "fr",
    ),
  );
  uiEmpty.render();
  let nodes = await uiEmpty.settle();
  const allText = textOf(nodes);
  assert.ok(!allText.includes("mesurés en continu"), "AUI-1631: posture guide must not promise continuous measurement");
  assert.ok(allText.includes("plafonds configurés"), "AUI-1631: posture guide must state configured ceilings");
  assert.ok(!allText.includes("Voir la configuration"), "AUI-1633: brokers empty state must hide configuration action without configuration_read");
  // AUI-2937: Tabs.List has accessible group name
  const tabList = nodes.find((n) => n["aria-label"] === "Registres de supervision");
  assert.ok(tabList, "AUI-2937: Tabs.List must carry accessible group label");
  // AUI-2900: no opacity-70 dimming on tab counters
  const tabWorkers = nodes.find((n) => n["data-testid"] === "supervision-tab-workers");
  assert.ok(!JSON.stringify(tabWorkers).includes("opacity-70"), "AUI-2900: tab counter must not use opacity-70");
  // AUI-2930: cadence controls present
  assert.ok(nodes.find((n) => n["data-testid"] === "supervision-cadence-30000"));
  assert.ok(nodes.find((n) => n["data-testid"] === "supervision-cadence-120000"));
  assert.ok(nodes.find((n) => n["data-testid"] === "supervision-cadence-0"));
  // AUI-2933: explicit manual refresh button
  assert.ok(nodes.find((n) => n["data-testid"] === "supervision-manual-refresh"));

  // AUI-2931 + AUI-2932 + AUI-2934: search >128 chars & resource permissions + feminine singular agreement
  nodes.find((n) => n["data-testid"] === "supervision-search-input").onChange({ target: { value: `${longName} Export` } });
  nodes = uiEmpty.render();
  const resTabText = textOf([nodes.find((n) => n["data-testid"] === "supervision-tab-resources")]);
  assert.ok(resTabText.includes("1 sur 1 chargée"), `AUI-2931/2932/2934: expected feminine singular 1 sur 1 chargée for >128 char + permission match, got ${resTabText}`);
  uiEmpty.close();

  // With configuration_read + worker + broker: verify AUI-1632, AUI-1633 (granted), AUI-1635, AUI-2931 (broker prev incarnation)
  const fullApi = {
    readBudgetStopped: false,
    workers: async () => ({ items: [w1], next_cursor: null }),
    brokers: async () => ({ items: [prevIncBroker], next_cursor: null }),
    resources: async () => ({ items: [], next_cursor: null }),
  };
  const uiFull = _track(
    shallowView(
      "views/SupervisionView",
      "SupervisionView",
      { api: fullApi, context: supCtxWithConfig, principal, refreshSignal: 0, onNavigate: (v) => navigated.push(v) },
      "fr",
    ),
  );
  uiFull.render();
  nodes = await uiFull.settle();
  // Search broker previous incarnation warning (AUI-2931)
  nodes.find((n) => n["data-testid"] === "supervision-search-input").onChange({ target: { value: "ancienne incarnation" } });
  nodes = uiFull.render();
  const bTabText = textOf([nodes.find((n) => n["data-testid"] === "supervision-tab-brokers")]);
  assert.ok(bTabText.includes("1 sur 1 chargé"), `AUI-2931/2932: broker previous incarnation must match, got ${bTabText}`);
  nodes.find((n) => n["data-testid"] === "supervision-search-input").onChange({ target: { value: "" } });
  nodes = uiFull.render();

  // Inspect worker -> verify AUI-1635 self-labeled summary & AUI-1632 session journal button
  const inspectBtns = nodes.filter((n) => typeof n.onClick === "function" && textOf(n.children) === uiFull.t("inspect"));
  inspectBtns[0].onClick();
  nodes = uiFull.render();
  const drawer = nodes.find((n) => n.dataTestId === "supervision-inspection-drawer");
  assert.ok(drawer.summary.who.includes("Environnement d’exécution"), "AUI-1635: worker who must clarify runtime, not author");
  const openJournalBtn = nodes.find((n) => n["data-testid"] === "supervision-worker-open-journal");
  assert.ok(openJournalBtn, "AUI-1632: worker detail must offer link to session journal");
  openJournalBtn.onClick();
  assert.deepEqual(navigated, ["journal"]);
  // Verify in-memory handoff (zero browser storage) transfers the worker session to JournalView
  assert.deepEqual(consumePendingJournalScope(), {
    resource: { kind: "session", resource_id: secondUuid },
  });
  assert.equal(consumePendingJournalScope(), null);
  setPendingJournalScope({ resource: { kind: "session", resource_id: secondUuid }, display_name: "Session S" });
  const scopedJournalCalls = [];
  const scopedJournalUi = _track(
    shallowView(
      "views/JournalView",
      "JournalView",
      {
        api: {
          readBudgetStopped: false,
          recentEvents: async (sel) => {
            scopedJournalCalls.push(sel);
            return {
              items: [],
              next_cursor: null,
              live_cursor: null,
              read_receipt: { request_id: "rs1", audit_event_id: "as1", received_at: "2026-12-21T10:00:00Z" },
            };
          },
        },
        context: context(),
        refreshSignal: 0,
      },
      "fr",
    ),
  );
  scopedJournalUi.render();
  await scopedJournalUi.settle();
  assert.deepEqual(scopedJournalCalls[0]?.resource, { kind: "session", resource_id: secondUuid });
  scopedJournalUi.close();
  uiFull.close();

  // AUI-2936: readBudgetStopped renders dedicated recovery banner and probes ONE source first
  let allowCalled = 0;
  const probeCalls = [];
  const budgetApi = {
    readBudgetStopped: true,
    allowReadAfterOperatorAction() {
      allowCalled += 1;
    },
    workers: async () => {
      probeCalls.push("workers");
      return { items: [], next_cursor: null };
    },
    brokers: async () => {
      probeCalls.push("brokers");
      return { items: [], next_cursor: null };
    },
    resources: async () => {
      probeCalls.push("resources");
      return { items: [], next_cursor: null };
    },
  };
  const uiBudget = _track(shallowView("views/SupervisionView", "SupervisionView", { api: budgetApi, context: supCtx, principal, refreshSignal: 0 }, "fr"));
  uiBudget.render();
  nodes = await uiBudget.settle();
  const budgetBanner = nodes.find((n) => n["data-testid"] === "supervision-budget-banner");
  assert.ok(budgetBanner, "AUI-2936: dedicated budget banner must render when readBudgetStopped is true");
  probeCalls.length = 0;
  nodes.find((n) => n["data-testid"] === "supervision-budget-resume").onClick();
  await uiBudget.settle();
  assert.equal(allowCalled, 1, "AUI-2936: resume must call allowReadAfterOperatorAction");
  assert.deepEqual(probeCalls, ["workers"], "AUI-2936: while budget remains stopped, resume must probe ONLY ONE source");
  uiBudget.close();
});

test("AUI-1675, AUI-1676, AUI-1677, AUI-1678, AUI-1681, AUI-1682, AUI-1683, AUI-3019: shared BuildIdentity store, localization, revisions, announcements, and HealthStatusPill", async (t) => {
  const revA = "a".repeat(40);
  const revB = "b".repeat(40);
  const bundle = frontendIdentity("1.0.0", "build-1", revA);
  globalThis.__AI_GUARD_FRONTEND_IDENTITY__ = bundle;
  t.after(() => { delete globalThis.__AI_GUARD_FRONTEND_IDENTITY__; });

  // AUI-3019: French service labels have no untranslated Dashboard/Gateway/Bundle
  const frRows = identityRows(bundle, {
    dashboard: { kind: "available", identity: { schema_version: 1, product: "ai-guard", version: "1.0.0", component: "dashboard", build: { id: "build-1", revision: revA } } },
    gateway: { kind: "available", identity: { schema_version: 1, product: "ai-guard", version: "1.0.0", component: "gateway", build: { id: "build-1", revision: revB } } },
  }, "fr");
  assert.deepEqual(frRows.map((r) => r.label), ["Interface", "Tableau de bord", "Passerelle"]);
  assert.ok(!frRows[0].message.includes("Bundle"), "AUI-3019: FR frontend row must not say Bundle");

  const enRows = identityRows(bundle, { dashboard: { kind: "loading" }, gateway: { kind: "loading" } }, "en");
  assert.deepEqual(enRows.map((r) => r.label), ["Frontend", "Dashboard", "Gateway"]);

  // AUI-1677: BuildIdentityAnnouncements honors locale
  const enMsgs = [];
  const ann = new BuildIdentityAnnouncements(bundle, (m) => enMsgs.push(m));
  ann.update(
    {
      dashboard: { kind: "available", identity: { schema_version: 1, product: "ai-guard", version: "1.0.0", component: "dashboard", build: { id: "build-1", revision: revA } } },
      gateway: { kind: "available", identity: { schema_version: 1, product: "ai-guard", version: "1.0.0", component: "gateway", build: { id: "build-1", revision: revB } } },
    },
    "en",
  );
  assert.deepEqual(enMsgs, ["Build mismatch"]);

  // AUI-1675: shared store across two simultaneous acquirers performs only 2 fetches total
  const calls = [];
  const mockFetch = async (path) => {
    calls.push(path);
    const gateway = path === "/api/v1/gateway/status";
    return Response.json({
      schema_version: 1,
      product: "ai-guard",
      version: "1.0.0",
      component: gateway ? "gateway" : "dashboard",
      build: { id: "build-1", revision: gateway ? revB : revA },
    });
  };
  const h1 = acquireSharedBuildIdentityStore(mockFetch);
  const h2 = acquireSharedBuildIdentityStore(mockFetch);
  assert.equal(h1.store, h2.store, "AUI-1675: two subscribers must share one store instance");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.length, 2, "AUI-1675: only 2 public status fetches total across shared subscribers");
  h1.release();
  h1.release(); // idempotent release branch
  h2.release();

  // Mount BOTH BuildIdentityPill and HealthStatusPill simultaneously
  const fetchCalls = [];
  t.mock.method(globalThis, "fetch", async (path) => {
    fetchCalls.push(path);
    const gateway = path === "/api/v1/gateway/status";
    return Response.json({
      schema_version: 1,
      product: "ai-guard",
      version: "1.0.0",
      component: gateway ? "gateway" : "dashboard",
      build: { id: "build-1", revision: gateway ? revB : revA },
    });
  });

  const uiPill = _track(shallowView("components/BuildIdentityPill", "BuildIdentityPill", {}, "fr"));
  const uiHealth = _track(
    shallowView(
      "components/HealthStatusPill",
      "HealthStatusPill",
      {
        capabilities: {
          deployment_mode: "enterprise",
          decision_engine: { label: "Rust deterministic" },
          features: { ai_assistant_enabled: true, ai_assistant_provider_label: null, persistent_sessions_enabled: false },
        },
        authMethod: "oidc",
      },
      "en",
    ),
  );
  uiPill.render();
  uiHealth.render();
  await uiPill.settle();
  await uiHealth.settle();
  const pillNodes = uiPill.render();
  const healthNodes = uiHealth.render();

  assert.equal(fetchCalls.length, 2, "AUI-1675: BuildIdentityPill + HealthStatusPill share one initial fetch pair");

  // AUI-1676: BuildIdentityPill shortStatus is visible on mobile (no hidden sm:inline)
  const pillBtn = pillNodes.find((n) => n.tag === "button");
  assert.ok(!pillBtn.children.at(-1).props.className.includes("hidden sm:inline"), "AUI-1676: mobile pill must keep status visible");

  // AUI-1677: live announcement populated
  const pillAnn = pillNodes.find((n) => n["data-testid"] === "build-identity-announcement");
  assert.equal(textOf([pillAnn]), "Builds différents");

  // AUI-1678: revision displayed and divergent gateway row flagged
  const pillText = textOf(pillNodes);
  assert.ok(pillText.includes(revA) && pillText.includes(revB), "AUI-1678: both revisions must be displayed in detail");
  const gatewayRow = pillNodes.find((n) => n["data-component"] === "gateway");
  assert.equal(gatewayRow["data-divergent"], "true", "AUI-1678: divergent gateway row must be marked");

  // AUI-1681: HealthStatusPill aria-label includes result
  const healthBtn = healthNodes.find((n) => n["data-testid"] === "header-health-pill");
  assert.ok(healthBtn["aria-label"].includes("Check versions"), `AUI-1681: aria-label must include result, got ${healthBtn["aria-label"]}`);

  // AUI-1682: HealthStatusPill refresh button explicitly says Refresh versions
  const healthDialog = healthNodes.find((n) => n.dataTestId === "health-diagnostic-dialog");
  assert.ok(textOf(healthDialog.footer).includes("Refresh versions"), "AUI-1682: refresh button must clarify versions-only refresh");

  // AUI-1683: EN diagnostic never says "Actif" when ai_assistant_provider_label is null
  const healthText = textOf(healthNodes);
  assert.ok(healthText.includes("Active") && !healthText.includes("Actif"), "AUI-1683: EN diagnostic must localize fallback to Active");

  uiPill.close();
  uiHealth.close();
});

test("AUI-1679, AUI-1680, AUI-3010: CommandPaletteModal has no nested button in option, live empty status outside listbox, and padded unclipped focus ring", () => {
  const file = new URL("../src/components/CommandPaletteModal.tsx", import.meta.url);
  const require = createRequire(file);
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const slots = [];
  let cursor = 0;
  function useState(initial) {
    const i = cursor++;
    if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
    return [slots[i], (next) => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
  }
  function useMemo(make, deps) {
    const cell = useState({})[0];
    if (!deps || !cell.deps || deps.length !== cell.deps.length || deps.some((d, j) => !Object.is(d, cell.deps[j]))) {
      cell.deps = deps;
      cell.value = make();
    }
    return cell.value;
  }
  const hooks = {
    useState,
    useMemo,
    useRef: (v) => useState({ current: v })[0],
    useId: () => "palette-list-id",
    useEffect: () => {},
  };
  const labels = localization("fr");
  const mod = {};
  compileFunction(outputText, ["exports", "require"])(mod, (spec) => {
    if (spec === "react") return hooks;
    if (spec === "lucide-react") return new Proxy({}, { get: (_, k) => String(k) });
    if (spec.endsWith("i18n/index.tsx")) return { useI18n: () => labels };
    if (spec.endsWith(".tsx")) return { NativeDialog: ({ children }) => children };
    return require(spec);
  });

  const actions = [
    { id: "a", label: "Supervision", group: "Navigation", onSelect: () => {} },
    { id: "b", label: "Journal", group: "Navigation", onSelect: () => {} },
  ];
  const renderPalette = () => {
    cursor = 0;
    return collect(mod.CommandPaletteModal({ open: true, onClose: () => {}, actions }));
  };

  let nodes = renderPalette();

  // AUI-1679: options are <li role="option"> with NO nested <button>
  const options = nodes.filter((n) => n.role === "option");
  assert.equal(options.length, 2);
  assert.ok(options.every((opt) => opt.tag === "li"));
  assert.ok(!nodes.some((n) => n.tag === "button" && n["data-testid"]?.startsWith("palette-action-")));

  // AUI-3010: listbox has internal padding so focus ring is never clipped
  const listbox = nodes.find((n) => n.role === "listbox");
  assert.ok(listbox.className.includes("p-1.5"), "AUI-3010: listbox must reserve inner padding for focus ring");
  assert.ok(options[0].className.includes("focus-visible:ring-2"), "AUI-3010: option must render explicit focus-visible ring");

  // AUI-1680: empty search renders status OUTSIDE listbox and announces return of results
  nodes.find((n) => n["data-testid"] === "palette-search-input").onChange({ target: { value: "zzzz-none" } });
  nodes = renderPalette();
  const statusEmpty = nodes.find((n) => n["data-testid"] === "palette-status");
  assert.equal(statusEmpty.role, "status");
  assert.equal(statusEmpty["aria-live"], "polite");
  assert.equal(textOf([statusEmpty]), labels.t("noResults"));
  assert.equal(nodes.filter((n) => n.role === "option").length, 0);

  // Return to results -> announces count
  nodes.find((n) => n["data-testid"] === "palette-search-input").onChange({ target: { value: "Jour" } });
  nodes = renderPalette();
  const statusBack = nodes.find((n) => n["data-testid"] === "palette-status");
  assert.equal(textOf([statusBack]), "1 commande disponible");
});
