// Phase 1B-M309 Tranche s2_egress (66 findings: 17 P1, 44 P2, 5 P3)
// Real component + model verification covering 100% of P1s and key P2/P3 behaviors.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { HumanApiError } from "../src/human-api.ts";
import {
  parseAndValidateBulkDestinations,
  parseBulkDestinations,
} from "../src/egress-input-validation.ts";
import { catalogue, context, secondUuid, tenantScope, uuid } from "./human-fixtures.mjs";

const _open = [];
afterEach(() => {
  while (_open.length) _open.pop().close();
});

const NOW_ISO = "2026-12-27T14:00:00Z";
const EARLIER_ISO = "2026-12-27T12:00:00Z";
const THIRD_UUID = "33333333-3333-4333-8333-333333333333";
const RECEIPT = { request_id: uuid, audit_event_id: secondUuid, received_at: NOW_ISO };

function loadI18nMessages() {
  const file = new URL("../src/i18n/index.tsx", import.meta.url);
  const src = readFileSync(file, "utf8");
  const start = src.indexOf("const MESSAGES =");
  const end = src.indexOf("} as const;", start);
  const expr = src.slice(start + "const MESSAGES =".length, end + 1);
  return compileFunction(`return (${expr});`, [])();
}

const I18N_MESSAGES = loadI18nMessages();
const COMPILED_CACHE = new Map();

function getCompiled(relPath) {
  const file = new URL(`../src/${relPath}.tsx`, import.meta.url);
  const src = readFileSync(file, "utf8");
  const cached = COMPILED_CACHE.get(relPath);
  if (cached && cached.src === src) return cached.fn;
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const fn = compileFunction(outputText, ["exports", "require"]);
  COMPILED_CACHE.set(relPath, { src, fn });
  return fn;
}

function collectNodes(node, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out);
    return out;
  }
  if (!node || typeof node !== "object") return out;
  if (typeof node.type === "function") {
    const rendered = node.type(node.props ?? {});
    return collectNodes(rendered, out);
  }
  if (node.props) {
    out.push({
      ...node.props,
      tag: typeof node.type === "string" ? node.type : String(node.type),
      key: node.key,
    });
    for (const slot of ["title", "subtitle", "description", "action", "footer", "children"]) {
      if (node.props[slot] !== undefined) collectNodes(node.props[slot], out);
    }
  }
  return out;
}

function textOf(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && node.props) {
    return [
      textOf(node.props.title),
      textOf(node.props.subtitle),
      textOf(node.props.description),
      textOf(node.props.action),
      textOf(node.props.footer),
      textOf(node.props.children),
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (typeof node === "object" && "children" in node) return textOf(node.children);
  return "";
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mountComponent(relPath, exportName, initialProps, initialLocale = "fr") {
  const file = new URL(`../src/${relPath}.tsx`, import.meta.url);
  const require = createRequire(file);
  const compiled = getCompiled(relPath);

  const slots = [];
  const effects = [];
  const toasts = [];
  let cursor = 0;
  let idSeq = 0;
  let props = { ...initialProps };
  let locale = initialLocale;

  const setLocaleFn = (next) => {
    locale = next;
  };
  const i18nByLocale = {
    fr: {
      locale: "fr",
      t: (k) => I18N_MESSAGES.fr[k] ?? k,
      setLocale: setLocaleFn,
    },
    en: {
      locale: "en",
      t: (k) => I18N_MESSAGES.en[k] ?? k,
      setLocale: setLocaleFn,
    },
  };
  const makeI18n = () => i18nByLocale[locale];

  function useState(initial) {
    const i = cursor++;
    if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
    return [
      slots[i],
      (next) => {
        slots[i] = typeof next === "function" ? next(slots[i]) : next;
      },
    ];
  }
  function useMemo(fn, deps) {
    const cell = useState({})[0];
    if (!deps || !cell.deps || deps.length !== cell.deps.length || deps.some((d, j) => !Object.is(d, cell.deps[j]))) {
      cell.deps = deps;
      cell.value = fn();
    }
    return cell.value;
  }
  const hooks = {
    memo: (fn) => fn,
    useState,
    useMemo,
    useId: () => useState(() => `id-${++idSeq}`)[0],
    useRef: (v) => useState({ current: v })[0],
    useCallback: (fn, deps) => useMemo(() => fn, deps),
    useEffect: (fn, deps) => {
      const slot = useState({})[0];
      useMemo(() => {
        effects.push(() => {
          slot.stop?.();
          slot.stop = fn();
        });
      }, deps);
    },
  };

  const makePassThrough = (name) => name;
  const uiStubs = new Proxy({}, { get: (_, k) => makePassThrough(String(k)) });
  const radixStubs = {
    Tabs: new Proxy({}, { get: (_, k) => `Tabs.${String(k)}` }),
    DropdownMenu: new Proxy({}, { get: (_, k) => `DropdownMenu.${String(k)}` }),
  };
  const toastStub = {
    success: (m) => toasts.push({ kind: "success", msg: m }),
    error: (m) => toasts.push({ kind: "error", msg: m }),
    info: (m) => toasts.push({ kind: "info", msg: m }),
    warning: (m) => toasts.push({ kind: "warning", msg: m }),
  };

  const exportsObj = {};
  compiled(exportsObj, (spec) => {
    if (spec === "react") return hooks;
    if (spec === "lucide-react" || spec === "recharts") return uiStubs;
    if (spec.endsWith("i18n/index.tsx")) return { useI18n: () => makeI18n() };
    if (spec.endsWith("Toast.tsx")) return { useToast: () => toastStub };
    if (spec.endsWith("RadixPrimitives.tsx")) return radixStubs;
    if (spec.endsWith(".tsx")) return uiStubs;
    return require(spec);
  });

  const Comp = exportsObj[exportName];
  assert.equal(typeof Comp, "function", `Component ${exportName} not found in ${relPath}`);

  function render(nextProps) {
    if (nextProps) props = { ...props, ...nextProps };
    cursor = 0;
    const tree = Comp(props);
    const nodes = collectNodes(tree);
    for (const eff of effects.splice(0)) eff();
    return nodes;
  }

  const handle = {
    toasts,
    render,
    setLocale(next) {
      locale = next;
      return render();
    },
    async settle(rounds = 3) {
      let nodes = render();
      for (let i = 0; i < rounds; i += 1) {
        await setImmediate();
        nodes = render();
      }
      return nodes;
    },
    close() {
      for (const cell of slots) {
        if (cell && typeof cell === "object" && typeof cell.stop === "function") {
          cell.stop();
          cell.stop = undefined;
        }
      }
    },
  };
  _open.push(handle);
  return handle;
}

function makeSummary(overrides = {}) {
  return {
    version: 1,
    evaluated_at: NOW_ISO,
    active_policies: 1,
    active_grants: 2,
    pending_reviews: 0,
    allowed_attempts: 1,
    denied_attempts: 1,
    direct_drops: 1,
    revoking_policies: 1,
    active_kill_switches: 1,
    default_deny_active: true,
    read_receipt: RECEIPT,
    ...overrides,
  };
}

function makeCoverage(overrides = {}) {
  return {
    version: 1,
    evaluated_at: EARLIER_ISO,
    default_policy: "deny_all",
    enforcement_mode: "broker_proxy_v1",
    broker_proxy: { status: "active", open_channels: 2, last_channel_at: NOW_ISO },
    web_egress_mediator: {
      status: "not_configured",
      revocation_latency_max_seconds: 30,
      enforces_pinned_ip_dial: false,
      enforces_ssrf_block: false,
    },
    direct_attempt_sensor: {
      status: "direct_attempts_unobserved",
      backend: "linux_netfilter",
      host_platform: "linux",
      observed_drops_total: 0,
      last_observation_at: null,
      honesty_note: "Linux direct-attempt drop sensor is not attached on this instance.",
    },
    tls_inspection: {
      mode: "opaque_connect_tunnel",
      inspects_payload: false,
      note: "Opaque tunnel",
    },
    remote_tools: {
      web_tools_mediated: false,
      mcp_remote_mediated: false,
      uncovered_paths: ["worker_v2_web_off_pod_mediator_unconfigured"],
    },
    read_receipt: RECEIPT,
    ...overrides,
  };
}

function makePolicy(overrides = {}) {
  return {
    policy_id: "pol-tenant-1",
    session_id: "tenant",
    session_label: "Tenant Astérive",
    owner_display_name: "Claire Moreau",
    revision: "3",
    status: "active",
    default_action: "deny",
    destinations: [{ host: "api.github.com", port: 443, protocol: "https" }],
    updated_at: NOW_ISO,
    expires_at: "2026-12-28T14:00:00Z",
    can_manage: true,
    ...overrides,
  };
}

function makeGrant(overrides = {}) {
  return {
    grant_id: "grant-1",
    source_kind: "policy_scope",
    selector_kind: "tenant",
    session_id: null,
    session_label: "Tenant Astérive",
    revision: "3",
    epoch: "2",
    status: "active",
    destinations: [{ host: "api.github.com", port: 443, protocol: "https" }],
    approver_display_name: "Claire Moreau",
    reason: "Accès GitHub",
    issued_at: NOW_ISO,
    expires_at: "2026-12-28T14:00:00Z",
    revoked_at: null,
    can_revoke: true,
    ...overrides,
  };
}

function makeAttempt(overrides = {}) {
  return {
    attempt_id: "att-1",
    kind: "decision",
    decision_id: "dec-1",
    grant_id: null,
    session_id: uuid,
    session_label: "Session Analyse",
    worker_id: "wrk-1",
    destination: "api.github.com:443",
    host: "api.github.com",
    port: 443,
    protocol: "https",
    outcome: "review",
    reason: "not_in_policy",
    policy_source: "default_deny",
    connection_status: "not_observed",
    connection_failure: null,
    bytes_up: null,
    bytes_down: null,
    duration_ms: null,
    ipv4_no_route: null,
    ipv6_no_route: null,
    observed_at: NOW_ISO,
    audit_seq: "43",
    can_approve: true,
    ...overrides,
  };
}

function makeInspection(overrides = {}) {
  return {
    version: 1,
    schema_version: 16,
    scope: { tenant_id: "tenant-a", control_namespace_uuid: uuid },
    selector: { kind: "tenant" },
    head: { presence: "present", revision: 3, epoch: 2, state: "active" },
    tenant_ceiling: { status: "active", revision: 3, epoch: 2, digest: "a".repeat(64) },
    session_resource: "not_applicable",
    observed_at: NOW_ISO,
    coverage: "policy_registry_metadata",
    historical: true,
    ...overrides,
  };
}

function makeFullAdminContext(opsOverride = null) {
  return {
    ...context("ctx-egress-admin", "administration"),
    operations: catalogue(
      opsOverride ?? {
        egress_policies_read: tenantScope,
        egress_attempts_read: tenantScope,
        egress_grants_read: tenantScope,
        egress_coverage_read: tenantScope,
        egress_summary_read: tenantScope,
        egress_grant_approve: tenantScope,
        egress_grant_revoke: tenantScope,
        resources_read: tenantScope,
      },
    ),
  };
}

// ===========================================================================
// 1. EgressKillSwitchPanel (AUI-1703, AUI-1704)
// ===========================================================================

test("AUI-1703 & AUI-1704: EgressKillSwitchPanel reports slice count, expands 3/4/25 items, and renders full reason/actor without truncate", () => {
  const longReason = "Motif très détaillé d’arrêt d’urgence ".repeat(14).slice(0, 500).trim();
  const longActor = "Opérateur Principal Sécurité Organisation ".repeat(4).slice(0, 150).trim();
  const makeTelemetry = (count, totalCount = count) => ({
    window: "24h",
    evaluated_at: NOW_ISO,
    verdicts: { allow: 1, deny: 0, review: 0, total: 1 },
    latency: { p50_ms: 10, p95_ms: 20, sample_count: 1, series: [] },
    egress: { allowed_count: 5, blocked_count: 2, active_grants: 1 },
    kill_switches: {
      active_count: 1,
      total_count: totalCount,
      recent: Array.from({ length: count }, (_, idx) => ({
        revocation_id: `rev-${idx + 1}`,
        subject_label: `Session #${idx + 1}`,
        reason: idx === 0 ? longReason : `Reason ${idx + 1}`,
        actor_display_name: idx === 0 ? longActor : `Actor ${idx + 1}`,
        active: idx === 0,
        revoked_at: NOW_ISO,
      })),
    },
  });

  // 3 items: no toggle button needed
  const ui3 = mountComponent("components/charts/EgressKillSwitchPanel", "EgressKillSwitchPanel", {
    telemetry: makeTelemetry(3, 3),
  });
  let nodes = ui3.render();
  assert.equal(nodes.filter((n) => n["data-testid"] === "egress-killswitch-recent-item").length, 3);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-killswitch-toggle-recent"), undefined);

  // 4 items (total 12): starts at 3, announces "3 sur 4 (12 au total)", expands to 4 and collapses back
  const ui4 = mountComponent("components/charts/EgressKillSwitchPanel", "EgressKillSwitchPanel", {
    telemetry: makeTelemetry(4, 12),
  });
  nodes = ui4.render();
  const summary = nodes.find((n) => n["data-testid"] === "egress-killswitch-recent-summary");
  assert.match(textOf(summary), /3 sur 4/);
  assert.match(textOf(summary), /12 au total/);
  assert.equal(nodes.filter((n) => n["data-testid"] === "egress-killswitch-recent-item").length, 3);

  const toggle = nodes.find((n) => n["data-testid"] === "egress-killswitch-toggle-recent");
  assert.equal(toggle["aria-expanded"], false);
  assert.ok(toggle["aria-controls"]);
  toggle.onClick();
  nodes = ui4.render();
  assert.equal(nodes.filter((n) => n["data-testid"] === "egress-killswitch-recent-item").length, 4);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-killswitch-toggle-recent")["aria-expanded"], true);

  // 25 items + full non-truncated reason & actor
  const ui25 = mountComponent("components/charts/EgressKillSwitchPanel", "EgressKillSwitchPanel", {
    telemetry: makeTelemetry(25, 25),
  });
  nodes = ui25.render();
  nodes.find((n) => n["data-testid"] === "egress-killswitch-toggle-recent").onClick();
  nodes = ui25.render();
  const items25 = nodes.filter((n) => n["data-testid"] === "egress-killswitch-recent-item");
  assert.equal(items25.length, 25);
  const firstItemText = textOf(items25[0]);
  assert.ok(firstItemText.includes(longReason), "full 500-char reason must be rendered");
  assert.ok(firstItemText.includes(longActor), "full 150-char actor must be rendered");
  const listParagraphs = nodes.filter((n) => n.tag === "p" && textOf(n).includes(longReason.slice(0, 20)));
  assert.ok(listParagraphs.length > 0);
  for (const p of listParagraphs) {
    assert.ok(!String(p.className ?? "").includes("truncate"), "reason/actor paragraphs must not truncate");
    assert.ok(String(p.className ?? "").includes("break-words"), "reason/actor paragraphs must wrap");
  }
});

// ===========================================================================
// 2. EgressGrantsPanel (AUI-1532, AUI-1533, AUI-1534, AUI-1535, AUI-1743, AUI-1753)
// ===========================================================================

test("AUI-1532..1535, AUI-1743, AUI-1753: EgressGrantsPanel stepper a11y, filtered empty, pill wrapping/contrast, temp grant guard & 100-cap notice", () => {
  const longHost = `${"very-long-subdomain-label".repeat(5)}.example.org`;
  const activePolicyGrant = makeGrant({
    grant_id: "pol-grant-1",
    source_kind: "policy_scope",
    status: "active",
    destinations: [{ host: longHost, port: 443, protocol: "https" }],
  });
  const activeTempGrant = makeGrant({
    grant_id: "tmp-grant-1",
    source_kind: "temporary_grant",
    status: "active",
    can_revoke: true,
  });
  const revokingGrant = makeGrant({
    grant_id: "rev-grant-1",
    source_kind: "policy_scope",
    status: "revoke_requested",
  });

  const ui = mountComponent("components/egress/EgressGrantsPanel", "EgressGrantsPanel", {
    mode: "revocations",
    grants: [activePolicyGrant, activeTempGrant, revokingGrant],
    canApprove: true,
    canRevoke: true,
    onOpenWizard() {},
    onRevokeGrant() {},
    onInspectGrant() {},
  });
  let nodes = ui.render();

  // AUI-1532: stepper marks current step with aria-current="step" & sr-only status
  const stepperLis = nodes.filter((n) => n.tag === "li" && n["aria-current"] === "step");
  assert.equal(stepperLis.length, 3, "each of 3 cards has 1 active step marked aria-current=step");
  assert.ok(nodes.some((n) => n.className === "sr-only" && textOf(n).includes("étape terminée")));
  assert.ok(nodes.some((n) => n.className === "sr-only" && textOf(n).includes("étape courante")));

  // AUI-1743: only policy_scope gets live revoke button; temporary_grant gets explicit non-unitary notice
  const revokeBtns = nodes.filter((n) => n["data-testid"] === "egress-live-revoke-btn");
  assert.equal(revokeBtns.length, 1, "only policy_scope active grant exposes revoke button");
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-temp-grant-no-unitary-revoke"));

  // AUI-1534 & AUI-1535: pill constrains width, breaks long host, and uses --ink-secondary for port/proto
  const destPill = nodes.find((n) => n["data-testid"] === "egress-grant-dest-pill");
  assert.ok(String(destPill.className).includes("max-w-full"));
  const hostSpan = nodes.find((n) => n.tag === "span" && textOf(n) === longHost);
  assert.ok(String(hostSpan.className).includes("break-all"));
  const portSpan = nodes.find((n) => n.tag === "span" && textOf(n).trim() === ":443 (HTTPS)");
  assert.ok(String(portSpan.className).includes("text-[var(--ink-secondary)]"));

  // AUI-1533: filtering to `revoked` with active grants loaded shows filtered-empty state + reset button (not generic empty title)
  nodes.find((n) => n["data-testid"] === "egress-revocations-filter-revoked").onClick();
  nodes = ui.render();
  const emptyNode = nodes.find((n) => n.tag === "EmptyState");
  assert.ok(emptyNode);
  assert.match(String(emptyNode.title), /Aucune autorisation avec le statut/);
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-grants-reset-filter-btn"));
  nodes.find((n) => n["data-testid"] === "egress-grants-reset-filter-btn").onClick();
  nodes = ui.render();
  assert.equal(nodes.filter((n) => n["data-testid"] === "egress-revocation-card").length, 3);

  // AUI-1753: 100 grants triggers explicit cap notice
  const hundredGrants = Array.from({ length: 100 }, (_, i) => makeGrant({ grant_id: `g-${i}` }));
  nodes = ui.render({ mode: "grants", grants: hundredGrants });
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-grants-limit-notice"));
});

// ===========================================================================
// 3. EgressCoveragePanel & EgressSummaryKpiStrip (AUI-1738..1742, AUI-1786)
// ===========================================================================

test("AUI-1738..1742 & AUI-1786: CoveragePanel mediator text states, latency guard, bounded 4096 scope, separate timestamps, Linux FR & proper plurals", () => {
  // KPI strip: pending_reviews=0 does not say "File vide", uses proper plurals (no "(s)") and shows 4,096 scope note
  const stripUi = mountComponent("components/egress/EgressCoveragePanel", "EgressSummaryKpiStrip", {
    summary: makeSummary({ pending_reviews: 0, allowed_attempts: 1, denied_attempts: 1, direct_drops: 1 }),
    onJumpTab() {},
  });
  let nodes = stripUi.render();
  const stripText = nodes.map((n) => `${n.sublabel ?? ""} ${textOf(n)}`).join(" ");
  assert.ok(!stripText.includes("File vide"), "AUI-1741: must not claim queue is clear without exhaustive read");
  assert.ok(stripText.includes("Aucune dans le relevé récent"));
  assert.ok(!stripText.includes("(s)"), "AUI-1786: zero parenthetical (s) plurals");
  assert.ok(stripText.includes("1 autorisée"));
  assert.ok(stripText.includes("1 blocage direct"));
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-summary-scope-note"));

  // Coverage panel: mediator not_configured + false flags + Linux unobserved + separate dates
  const covUi = mountComponent("components/egress/EgressCoveragePanel", "EgressCoveragePanel", {
    coverage: makeCoverage(),
    summary: makeSummary({ active_kill_switches: 1 }),
    canCoverage: true,
    canSummary: true,
  });
  nodes = covUi.render();

  // AUI-1738: explicit inactive text when booleans are false
  assert.equal(textOf(nodes.find((n) => n["data-testid"] === "egress-mediator-pinned-ip-badge")).trim(), "Connexion IP épinglée : inactive");
  assert.equal(textOf(nodes.find((n) => n["data-testid"] === "egress-mediator-ssrf-badge")).trim(), "Blocage SSRF : inactif");

  // AUI-1739: latency not applicable when mediator not_configured
  const latencyText = textOf(nodes.find((n) => n["data-testid"] === "egress-mediator-latency"));
  assert.match(latencyText, /Non applicable/);
  assert.ok(!latencyText.includes("≤ 30 s"));

  // AUI-1740: Linux unobserved note is localized in FR
  const honestyText = textOf(nodes.find((n) => n["data-testid"] === "egress-direct-sensor-honesty"));
  assert.match(honestyText, /compteurs noyau\/CNI/);
  assert.ok(!honestyText.includes("not attached"));

  // AUI-1741: breakdown scope note explicitly mentions 4 096 cap
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-breakdown-scope-note")), /4 096/);

  // AUI-1742: separate coverage.evaluated_at & sensor last_observation_at ("Aucune observation")
  const covEval = nodes.find((n) => n["data-testid"] === "egress-coverage-evaluated-at");
  assert.ok(covEval);
  assert.ok(nodes.some((n) => n.tag === "RelativeTime" && n.iso === EARLIER_ISO));
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-sensor-last-observation")), /Aucune observation/);

  // AUI-1786: singular 1 emergency stop without "(s)"
  assert.equal(textOf(nodes.find((n) => n["data-testid"] === "egress-emergency-stop-badge")).trim(), "1 arrêt d’urgence actif");

  // Flip mediator configured + true booleans + Linux observed + last_observation_at + 2 emergency stops
  nodes = covUi.render({
    coverage: makeCoverage({
      web_egress_mediator: {
        status: "configured",
        revocation_latency_max_seconds: 30,
        enforces_pinned_ip_dial: true,
        enforces_ssrf_block: true,
      },
      direct_attempt_sensor: {
        status: "observed",
        backend: "k8s_cilium_hubble",
        host_platform: "linux",
        observed_drops_total: 4,
        last_observation_at: NOW_ISO,
        honesty_note: "Observed.",
      },
    }),
    summary: makeSummary({ active_kill_switches: 2 }),
  });
  assert.equal(textOf(nodes.find((n) => n["data-testid"] === "egress-mediator-pinned-ip-badge")).trim(), "Connexion IP épinglée : active");
  assert.equal(textOf(nodes.find((n) => n["data-testid"] === "egress-mediator-ssrf-badge")).trim(), "Blocage SSRF : actif");
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-mediator-latency")), /Plafond théorique.*≤ 30 s/);
  assert.equal(textOf(nodes.find((n) => n["data-testid"] === "egress-emergency-stop-badge")).trim(), "2 arrêts d’urgence actifs");
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-direct-sensor-honesty")), /observées par le capteur noyau\/CNI/);
});

// ===========================================================================
// 4. EgressSimulatorCard (AUI-1536..1539, AUI-2655, AUI-2656, AUI-3007)
// ===========================================================================

test("AUI-1537 [P1], AUI-1536, AUI-1538, AUI-1539, AUI-2655, AUI-2656, AUI-3007: EgressSimulatorCard invalidates on change, guards late responses, recalls 4 values, splits errors & tracks disappeared session", async () => {
  const simCalls = [];
  let pendingSim = null;
  let currentResult = null;
  const sessionsA = [
    { id: uuid, label: "Session Alpha" },
    { id: secondUuid, label: "Session Beta" },
  ];
  const api = {
    egressSimulate: (req, signal) => {
      simCalls.push({ req, signal });
      pendingSim = deferred();
      return pendingSim.promise;
    },
  };

  const ui = mountComponent("components/egress/EgressSimulatorCard", "EgressSimulatorCard", {
    api,
    sessions: sessionsA,
    sessionsStatus: "partial",
    sessionsHasMore: true,
    onLoadMoreSessions() {},
    result: currentResult,
    onResult: (next) => {
      currentResult = next;
    },
  });
  let nodes = ui.render();

  // AUI-3007: Session select uses generous sm:col-span-8 column width (never narrow lg:col-span-3)
  const sessionSelect = nodes.find((n) => n["data-testid"] === "egress-sim-session-select");
  assert.ok(sessionSelect);
  assert.ok(nodes.some((n) => String(n.className ?? "").includes("sm:col-span-8")));
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-sim-load-more-sessions"));

  // AUI-1536 & AUI-2656: Invalid port alone marks ONLY port aria-invalid (host stays false) and re-translates on locale switch
  nodes.find((n) => n["data-testid"] === "egress-sim-host-input").onChange({ target: { value: "api.github.com" } });
  nodes.find((n) => n["data-testid"] === "egress-sim-port-input").onChange({ target: { value: "70000" } });
  nodes = ui.render({ result: currentResult });
  await nodes.find((n) => n["data-testid"] === "egress-sim-form").onSubmit({ preventDefault() {} });
  nodes = ui.render({ result: currentResult });
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-sim-host-input")["aria-invalid"], false);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-sim-port-input")["aria-invalid"], true);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-sim-port-input")["aria-describedby"], "egress-sim-port-error");
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-sim-port-error")), /Port invalide/);

  // Switch FR -> EN without editing fields: error immediately updates to EN (AUI-2656)
  nodes = ui.setLocale("en");
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-sim-port-error")), /Invalid port/);
  nodes = ui.setLocale("fr");

  // Fix port, select Session Alpha, submit, and resolve -> result displays all 4 evaluated values (AUI-1537)
  nodes.find((n) => n["data-testid"] === "egress-sim-port-input").onChange({ target: { value: "443" } });
  nodes.find((n) => n["data-testid"] === "egress-sim-session-select").onChange({ target: { value: uuid } });
  nodes = ui.render({ result: currentResult });
  const submitP1 = nodes.find((n) => n["data-testid"] === "egress-sim-form").onSubmit({ preventDefault() {} });
  pendingSim.resolve({
    version: 1,
    evaluated_at: NOW_ISO,
    host: "api.github.com",
    port: 443,
    protocol: "https",
    session_id: uuid,
    verdict: "allow",
    reason_code: "allowed_by_policy",
    matched_policy_id: "pol-1",
    matched_grant_id: null,
    ssrf_blocked: false,
    mutated: false,
    read_receipt: RECEIPT,
  });
  await submitP1;
  nodes = ui.render({ result: currentResult });
  assert.ok(currentResult !== null);
  const scopeBadge = nodes.find((n) => n["data-testid"] === "egress-sim-evaluated-scope");
  assert.match(textOf(scopeBadge), /Session Alpha/);
  // AUI-1538: read-only note uses --ink-secondary
  const noMutP = nodes.find((n) => n.tag === "p" && textOf(n).includes("Lecture seule"));
  assert.ok(String(noMutP.className).includes("text-[var(--ink-secondary)]"));
  // AUI-1539: TechDetailsButton localized in FR
  const techBtn = nodes.find((n) => n.tag === "TechDetailsButton");
  assert.ok(techBtn.entries.some((e) => e.label === "Code motif"));
  assert.ok(techBtn.entries.some((e) => e.label === "Autorisation associée" && e.value === "aucune"));

  // AUI-1537: Switching session to Session Beta immediately invalidates result!
  nodes.find((n) => n["data-testid"] === "egress-sim-session-select").onChange({ target: { value: secondUuid } });
  assert.equal(currentResult, null, "AUI-1537: switching session must invalidate prior verdict");

  // AUI-1537: In-flight late response for Session Beta discarded after switching back to global
  nodes = ui.render({ result: currentResult });
  const submitLate = nodes.find((n) => n["data-testid"] === "egress-sim-form").onSubmit({ preventDefault() {} });
  const lateDeferred = pendingSim;
  nodes = ui.render({ result: currentResult });
  nodes.find((n) => n["data-testid"] === "egress-sim-session-select").onChange({ target: { value: "" } });
  lateDeferred.resolve({
    version: 1,
    evaluated_at: NOW_ISO,
    host: "api.github.com",
    port: 443,
    protocol: "https",
    session_id: secondUuid,
    verdict: "deny",
    reason_code: "not_in_policy",
    matched_policy_id: null,
    matched_grant_id: null,
    ssrf_blocked: false,
    mutated: false,
    read_receipt: RECEIPT,
  });
  await submitLate;
  assert.equal(currentResult, null, "AUI-1537: stale in-flight response must be discarded");

  // AUI-2655: Session A disappears from refreshed sessions list -> warns & blocks simulation
  nodes = ui.render({ result: currentResult });
  nodes.find((n) => n["data-testid"] === "egress-sim-session-select").onChange({ target: { value: uuid } });
  nodes = ui.render({ sessions: [{ id: secondUuid, label: "Session Beta" }], result: currentResult });
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-sim-session-stale"));
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-sim-submit-btn").disabled, true);
  const beforeCalls = simCalls.length;
  await nodes.find((n) => n["data-testid"] === "egress-sim-form").onSubmit({ preventDefault() {} });
  assert.equal(simCalls.length, beforeCalls, "AUI-2655: disappeared session must not be submitted");
});

// ===========================================================================
// 5. EgressAttemptsPanel (AUI-1733, AUI-1734, AUI-1735, AUI-1736)
// ===========================================================================

test("AUI-1733 [P1], AUI-1734, AUI-1735, AUI-1736: EgressAttemptsPanel partial-page notice, filter empty, FR label search & row busy state", () => {
  // AUI-1733: 0 matching pending rows + hasMore=true -> must NOT say "Aucune demande réseau en attente"
  const pendingUi = mountComponent("components/egress/EgressAttemptsPanel", "EgressAttemptsPanel", {
    mode: "pending",
    attempts: [makeAttempt({ attempt_id: "a-allow", outcome: "allow" })],
    hasMore: true,
    loadingMore: false,
    canApprove: true,
    dismissedPendingIds: new Set(),
    onLoadMore() {},
    onApproveAttempt() {},
    onKeepDenied() {},
    onInspectAttempt() {},
  });
  let nodes = pendingUi.render();
  const partialEmpty = nodes.find((n) => n.tag === "EmptyState");
  assert.match(String(partialEmpty.title), /Aucune correspondance sur la page chargée/);
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-pending-partial-load-more-btn"));

  // AUI-1736: row busy disables both Keep Denied & Approve and renders busy status + row error
  nodes = pendingUi.render({
    attempts: [makeAttempt({ attempt_id: "att-busy", outcome: "review" })],
    hasMore: false,
    busyAttemptIds: new Set(["att-busy"]),
    attemptErrors: { "att-busy": "Audit temporairement indisponible" },
  });
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-pending-keep-denied-btn").loading, true);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-pending-keep-denied-btn").disabled, true);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-pending-approve-btn").disabled, true);
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-pending-row-busy"));
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-pending-row-error")), /Audit temporairement/);

  // AUI-1734 & AUI-1735: FR localized decision/scope search + filtered empty state with reset
  const journalUi = mountComponent("components/egress/EgressAttemptsPanel", "EgressAttemptsPanel", {
    mode: "journal",
    attempts: [
      makeAttempt({
        attempt_id: "j-1",
        outcome: "allow",
        session_label: "tenant scope",
        destination: "crates.io:443",
        host: "crates.io",
        connection_status: "connected",
        grant_id: "grt-1",
      }),
    ],
    hasMore: false,
    loadingMore: false,
    canApprove: true,
    dismissedPendingIds: new Set(),
    onLoadMore() {},
    onApproveAttempt() {},
    onKeepDenied() {},
    onInspectAttempt() {},
  });
  nodes = journalUi.render();
  // Search by localized FR decision "Autorisé"
  nodes.find((n) => n["data-testid"] === "egress-journal-search").onChange({ target: { value: "Autorisé" } });
  nodes = journalUi.render();
  assert.equal(nodes.filter((n) => n["data-testid"] === "egress-journal-row").length, 1);
  // Search by localized FR scope "Périmètre organisation"
  nodes.find((n) => n["data-testid"] === "egress-journal-search").onChange({ target: { value: "Périmètre organisation" } });
  nodes = journalUi.render();
  assert.equal(nodes.filter((n) => n["data-testid"] === "egress-journal-row").length, 1);
  // Unmatched search -> distinct filtered-empty message + reset button (not "Aucune tentative réseau enregistrée")
  nodes.find((n) => n["data-testid"] === "egress-journal-search").onChange({ target: { value: "introuvable-xyz" } });
  nodes = journalUi.render();
  const noMatch = nodes.find((n) => n.tag === "EmptyState");
  assert.match(String(noMatch.title), /Aucun résultat pour les filtres actifs/);
  nodes.find((n) => n["data-testid"] === "egress-attempts-reset-filters-btn").onClick();
  nodes = journalUi.render();
  assert.equal(nodes.filter((n) => n["data-testid"] === "egress-journal-row").length, 1);
});

// ===========================================================================
// 6. egress-input-validation.ts (AUI-1774 + 100% branch coverage)
// ===========================================================================

test("AUI-1774: bulk import distinguishes omitted port vs explicitly invalid port (never silently coerces invalid port to 443)", () => {
  // Invalid ports must NOT produce port 443 in parseBulkDestinations
  assert.deepEqual(parseBulkDestinations("api.github.com:70000"), []);
  assert.deepEqual(parseBulkDestinations("api.github.com:0"), []);
  assert.deepEqual(parseBulkDestinations("[2001:4860:4860::8888]:99999"), []);
  assert.deepEqual(parseBulkDestinations(JSON.stringify([{ host: "api.github.com", port: 70000 }])), []);
  assert.deepEqual(parseBulkDestinations(JSON.stringify([{ host: "api.github.com", port: "abc" }])), []);

  // Omitted ports default properly (443 for https/plain, 80 for http)
  const omitted = parseBulkDestinations(
    JSON.stringify([
      { host: "api.github.com" },
      { host: "example.org", protocol: "http" },
      { host: "custom.example.org", port: 8443 },
      { host: "plain80.example.org", port: 80 },
      { host: "plain443.example.org", port: 443 },
    ]),
  );
  assert.deepEqual(omitted, [
    { host: "api.github.com", port: 443, protocol: "https" },
    { host: "example.org", port: 80, protocol: "http" },
    { host: "custom.example.org", port: 8443, protocol: "tcp" },
    { host: "plain80.example.org", port: 80, protocol: "http" },
    { host: "plain443.example.org", port: 443, protocol: "https" },
  ]);

  // parseAndValidateBulkDestinations reports invalid explicit ports in FR and EN + malformed bracketed IPv6
  for (const loc of ["fr", "en"]) {
    const res = parseAndValidateBulkDestinations(
      [
        "api.github.com",
        "api.github.com:70000",
        "[2001:4860:4860::8888]:99999",
        "[2001:4860:4860::8888]garbage",
        "crates.io:8443",
        "http://example.org",
      ].join("\n"),
      loc,
    );
    assert.equal(res.valid.length, 3);
    assert.equal(res.rejected.length, 3);
    assert.ok(res.rejected.some((r) => r.includes("api.github.com:70000")));
    assert.ok(res.rejected.some((r) => r.includes("2001:4860:4860::8888:99999")));
  }

  // Non-object / empty-host / array-less JSON object branches for complete coverage
  assert.deepEqual(parseBulkDestinations(JSON.stringify({ unrelated: 1 })), []);
  assert.deepEqual(parseBulkDestinations(JSON.stringify([123, { host: "   " }])), []);
  assert.deepEqual(parseBulkDestinations("https://api.github.com:443/v1\nftp://ignored.example.org"), [
    { host: "api.github.com", port: 443, protocol: "https" },
  ]);
});

// ===========================================================================
// 7. EgressPolicyWizardModal (ALL 8 P1s: AUI-1763..1766, 1768..1771 + P2s)
// ===========================================================================

test("AUI-1763, AUI-1764, AUI-1772..1779, AUI-1782..1784, AUI-1758: Wizard Step 1 validation, filter threshold, capacity, undo, a11y & dirty close", async () => {
  const savedDrafts = [];
  let closedCount = 0;
  let simCalls = 0;
  const ui = mountComponent("components/EgressPolicyWizardModal", "EgressPolicyWizardModal", {
    open: true,
    onClose: () => {
      closedCount += 1;
    },
    onSaveDraftOnClose: (d) => savedDrafts.push(d),
    api: {
      simulatePolicy: async () => {
        simCalls += 1;
        return {
          version: 1,
          kind: "egress_policy_preview",
          dry_run: true,
          valid: true,
          evaluated_at: NOW_ISO,
          verdict: "allow",
          reason_code: "ok",
          summary_fr: "OK",
          summary_en: "OK",
          checks: [],
          conflicts: [],
          normalized_destinations: [],
          read_receipt: RECEIPT,
        };
      },
    },
    capabilities: null,
    existingPolicies: [makePolicy()],
    availableSessions: [
      { id: uuid, label: "Session Equipe" },
      { id: secondUuid, label: "Session Equipe" },
    ],
    initialDraft: {
      selector: "session",
      sessionId: "",
      destinations: [{ host: "api.github.com", port: 443, protocol: "https" }],
      ttlHours: 4,
    },
    onCommitted() {},
  });
  let nodes = await ui.settle();

  // AUI-1775: modal title & banner indicate replacement when active policy exists
  const dialog = nodes.find((n) => n.dataTestId === "egress-wizard-modal");
  assert.ok(dialog);
  // AUI-1758: TTL select has explicit 4h option
  const ttlOpts = nodes.filter((n) => n.tag === "option" && n.value === "4");
  assert.equal(ttlOpts.length, 1, "AUI-1758: 4-hour option must exist");

  // AUI-1772: Session options say "Session du registre", NEVER "Session active"
  const sessionCombo = nodes.find((n) => n.dataTestId === "egress-wizard-session-combobox");
  assert.ok(sessionCombo.options.every((o) => o.hint.includes("Session du registre") && !o.hint.includes("Session active")));
  // Homonymous sessions are disambiguated
  assert.notEqual(sessionCombo.options[0].label, sessionCombo.options[1].label);

  // AUI-1763 [P1]: Invalid/empty session shows error ON Step 1 without switching to Step 2
  await nodes.find((n) => n["data-testid"] === "egress-wizard-simulate-btn").onClick();
  nodes = ui.render();
  assert.equal(simCalls, 0);
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-step-1"), "must remain on Step 1");
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-session-error"), "AUI-1763: error must be visible on Step 1");

  // Switch to tenant scope -> replacement title & notice appear (AUI-1775)
  nodes.find((n) => n["data-testid"] === "egress-wizard-scope-select").onChange({ target: { value: "tenant" } });
  nodes = ui.render();
  assert.match(String(nodes.find((n) => n.dataTestId === "egress-wizard-modal").title), /Remplacer/);
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-existing-policy-notice"));

  // AUI-1784: Invalid port binds aria-invalid + aria-describedby to port input; invalid host binds to host field
  nodes.find((n) => n.dataTestId === "egress-wizard-host-combobox").onChange("crates.io");
  nodes.find((n) => n["data-testid"] === "egress-wizard-port-input").onChange({ target: { value: "70000" } });
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-add-dest").onClick();
  nodes = ui.render();
  const portInput = nodes.find((n) => n["data-testid"] === "egress-wizard-port-input");
  assert.equal(portInput["aria-invalid"], true);
  assert.equal(portInput["aria-describedby"], "egress-wizard-port-error");
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-port-error"));

  // AUI-1776 & AUI-1783: Applying a preset clears Step 1 errors and offers Undo!
  nodes.find((n) => n["data-testid"] === "egress-preset-balanced").onClick();
  nodes = ui.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-port-error"), undefined, "AUI-1783: preset clears field error");
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-preset-undo-banner"), "AUI-1776: undo banner shown");
  nodes.find((n) => n["data-testid"] === "egress-wizard-preset-undo-btn").onClick();
  nodes = ui.render();
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-draft-capacity")), /\(1 \/ 128/);

  // AUI-1777: Bulk import toggle exposes aria-expanded & aria-controls
  const bulkToggle = nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-toggle");
  assert.equal(bulkToggle["aria-expanded"], false);
  assert.equal(bulkToggle["aria-controls"], "egress-wizard-bulk-panel");
  bulkToggle.onClick();
  nodes = ui.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-toggle")["aria-expanded"], true);

  // AUI-1774: Bulk import rejects explicit invalid port without adding :443
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-input").onChange({
    target: { value: "badport.example.org:70000\napi.github.com:8443" },
  });
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-apply").onClick();
  nodes = ui.render();
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-inline-error")), /badport\.example\.org:70000/);

  // AUI-1778 & AUI-1779: Two ports on api.github.com have distinct aria-label + >=44px/28px target size
  const rm0 = nodes.find((n) => n["data-testid"] === "egress-wizard-remove-dest-0");
  const rm1 = nodes.find((n) => n["data-testid"] === "egress-wizard-remove-dest-1");
  assert.equal(rm0["aria-label"], "Retirer api.github.com:443");
  assert.equal(rm1["aria-label"], "Retirer api.github.com:8443");
  assert.ok(String(rm0.className).includes("min-h-[44px]") && String(rm0.className).includes("sm:min-h-[28px]"));

  // AUI-1764 [P1]: Add 5 more (total 7), filter to isolate 1, remove that 1 (down to 6) -> filter stays visible & clearable!
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-toggle").onClick();
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-input").onChange({
    target: { value: "a.example.org\nb.example.org\nc.example.org\nd.example.org\nunique-target.example.org" },
  });
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-apply").onClick();
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-dest-filter").onChange({ target: { value: "unique-target" } });
  nodes = ui.render();
  const removeUnique = nodes.find((n) => n["aria-label"] === "Retirer unique-target.example.org:443");
  assert.ok(removeUnique);
  removeUnique.onClick();
  nodes = ui.render();
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-dest-filter"), "AUI-1764: filter input stays visible while term is active");
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-draft-filter-empty"));
  nodes.find((n) => n["data-testid"] === "egress-wizard-clear-filter-btn").onClick();
  nodes = ui.render();
  assert.equal(nodes.filter((n) => String(n["data-testid"] ?? "").startsWith("egress-wizard-remove-dest-")).length, 6);

  // AUI-1773: Bulk import enforces 128 ceiling cleanly
  const manyHosts = Array.from({ length: 130 }, (_, i) => `h${i}.example.org`).join("\n");
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-toggle").onClick();
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-input").onChange({ target: { value: manyHosts } });
  nodes = ui.render();
  nodes.find((n) => n["data-testid"] === "egress-wizard-bulk-apply").onClick();
  nodes = ui.render();
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-draft-capacity")), /\(128 \/ 128/);
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-inline-error")), /plafond de 128/);

  // AUI-1782: Cancel while dirty prompts for abandon/save instead of silently discarding
  nodes.find((n) => n["data-testid"] === "egress-wizard-cancel-btn").onClick();
  nodes = ui.render();
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-discard-confirm"));
  assert.equal(closedCount, 0);
  nodes.find((n) => n["data-testid"] === "egress-wizard-save-draft-close").onClick();
  assert.equal(savedDrafts.length, 1);
  assert.equal(closedCount, 1);
});

test("AUI-1765, AUI-1766, AUI-1767, AUI-1768, AUI-1769, AUI-1770, AUI-1771, AUI-1780, AUI-1781 [6 P1s + 3 P2s]: Wizard concurrency, reopen isolation, Step 3 session/revision drift, revoke vs create, honest revoke_requested & AI explain states", async () => {
  let simDeferred = null;
  let explainDeferred = null;
  let inspectQueue = [];
  const replaceCalls = [];
  const revokeCalls = [];
  let closed = 0;

  const api = {
    simulatePolicy: (_req, signal) => {
      simDeferred = deferred();
      simDeferred.signal = signal;
      return simDeferred.promise;
    },
    explainPolicy: () => {
      explainDeferred = deferred();
      return explainDeferred.promise;
    },
    inspectEgressPolicy: async () => {
      if (inspectQueue.length > 0) return inspectQueue.shift();
      return makeInspection();
    },
    replaceEgressPolicy: async (req) => {
      replaceCalls.push(req);
      return {
        version: 1,
        operation_id: req.operation_id,
        action: "replace",
        selector: req.selector,
        revision: req.expected_revision + 1,
        policy_digest: "b".repeat(64),
        before_epoch: req.expected_epoch,
        after_epoch: req.expected_epoch + 1,
        state: "active",
        event_id: uuid,
        event_seq: 10,
        event_hash: "c".repeat(64),
        received_at: NOW_ISO,
      };
    },
    revokeEgressPolicy: async (req) => {
      revokeCalls.push(req);
      return {
        version: 1,
        operation_id: req.operation_id,
        action: "revoke",
        selector: req.selector,
        revision: req.expected_revision,
        policy_digest: "b".repeat(64),
        before_epoch: req.expected_epoch,
        after_epoch: req.expected_epoch + 1,
        state: "revoke_requested",
        event_id: uuid,
        event_seq: 11,
        event_hash: "d".repeat(64),
        received_at: NOW_ISO,
      };
    },
  };

  const ui = mountComponent("components/EgressPolicyWizardModal", "EgressPolicyWizardModal", {
    open: true,
    onClose: () => {
      closed += 1;
    },
    api,
    capabilities: { features: { ai_assistant_enabled: false }, catalog: { security_presets: [], known_hosts: [] } },
    existingPolicies: [makePolicy({ session_id: uuid, session_label: "Session Alpha", revision: "3" })],
    availableSessions: [{ id: uuid, label: "Session Alpha" }],
    initialDraft: {
      selector: "session",
      sessionId: uuid,
      destinations: [{ host: "api.github.com", port: 443, protocol: "https" }],
      ttlHours: 24,
    },
    onCommitted() {},
  });
  let nodes = await ui.settle();

  // AUI-1765 [P1] & AUI-1766 [P1]: Start simulation -> controls lock & dialog busy=true; close & reopen aborts old simulation!
  const simP1 = nodes.find((n) => n["data-testid"] === "egress-wizard-simulate-btn").onClick();
  nodes = ui.render();
  assert.equal(nodes.find((n) => n.dataTestId === "egress-wizard-modal").busy, true, "AUI-1766: dialog busy=true during simulation");
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-scope-select").disabled, true, "AUI-1765: controls locked during simulation");
  const oldSim = simDeferred;

  // Close & reopen modal while oldSim is still in flight
  ui.render({ open: false });
  nodes = ui.render({ open: true });
  assert.equal(oldSim.signal.aborted, true, "AUI-1766: closing wizard aborts previous simulation");
  oldSim.resolve({
    version: 1,
    kind: "egress_policy_preview",
    dry_run: true,
    valid: true,
    evaluated_at: NOW_ISO,
    verdict: "allow",
    reason_code: "ok",
    summary_fr: "Old sim",
    summary_en: "Old sim",
    checks: [],
    conflicts: [],
    normalized_destinations: [],
    read_receipt: RECEIPT,
  });
  await simP1;
  nodes = ui.render();
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-step-1"), "AUI-1766: stale sim must not jump reopened wizard to Step 2");

  // Run a fresh simulation with warning conflict to test AUI-1780, AUI-1781, AUI-1767
  const simP2 = nodes.find((n) => n["data-testid"] === "egress-wizard-simulate-btn").onClick();
  simDeferred.resolve({
    version: 1,
    kind: "egress_policy_preview",
    dry_run: true,
    valid: false,
    evaluated_at: NOW_ISO,
    verdict: "deny",
    reason_code: "ssrf",
    summary_fr: "Conflit",
    summary_en: "Conflict",
    checks: [],
    conflicts: [{ code: "ssrf", severity: "error", field: "destinations", message_fr: "SSRF", message_en: "SSRF", suggested_fix: null }],
    normalized_destinations: [{ host: "api.github.com", port: 443, protocol: "https" }],
    read_receipt: RECEIPT,
  });
  await simP2;
  nodes = ui.render();

  // AUI-1780: deterministic-only engine label & hint when ai_assistant_enabled=false
  const explainBtn = nodes.find((n) => n["data-testid"] === "egress-wizard-ai-explain-btn");
  assert.match(textOf(explainBtn), /analyseur déterministe/);
  assert.ok(!textOf(explainBtn).includes("avec l’IA"));

  // First explain succeeds with valid proposal
  const expP1 = explainBtn.onClick();
  explainDeferred.resolve({
    version: 1,
    source: "deterministic",
    provider_label: null,
    auto_applied: false,
    explanation_fr: "Retirer l'hôte interne",
    explanation_en: "Remove internal host",
    proposed_destinations: [{ host: "api.github.com", port: 443, protocol: "https" }],
    proposed_patch: null,
    server_validation: { valid: true, reason_code: "ok" },
    read_receipt: RECEIPT,
  });
  await expP1;
  nodes = ui.render();
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-ai-proposal"));

  // AUI-1781: Second explain fails -> prior proposal MUST disappear!
  const expP2 = nodes.find((n) => n["data-testid"] === "egress-wizard-ai-explain-btn").onClick();
  explainDeferred.reject(new Error("Service d’analyse indisponible"));
  await expP2;
  nodes = ui.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-ai-proposal"), undefined, "AUI-1781: failed explain must clear old proposal");
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-explain-error"));

  // Third explain succeeds -> applyAiProposal -> re-sim fails -> AUI-1767: old simulation MUST be cleared!
  const expP3 = nodes.find((n) => n["data-testid"] === "egress-wizard-ai-explain-btn").onClick();
  explainDeferred.resolve({
    version: 1,
    source: "deterministic",
    provider_label: null,
    auto_applied: false,
    explanation_fr: "OK",
    explanation_en: "OK",
    proposed_destinations: [{ host: "api.github.com", port: 443, protocol: "https" }],
    proposed_patch: null,
    server_validation: { valid: true, reason_code: "ok" },
    read_receipt: RECEIPT,
  });
  await expP3;
  nodes = ui.render();
  const applyP = nodes.find((n) => n["data-testid"] === "egress-wizard-apply-ai-btn").onClick();
  simDeferred.reject(new Error("Erreur de re-vérification"));
  await applyP;
  nodes = ui.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-sim-summary"), undefined, "AUI-1767: failed re-simulation must not keep prior result");
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-sim-error"));

  // Back to Step 1 -> fresh valid simulation -> Next inspects rev 3 -> Step 3 shows Session Alpha + rev 3 (AUI-1768, AUI-1769)
  nodes.find((n) => n["data-testid"] === "egress-wizard-back-btn").onClick();
  nodes = ui.render();
  const simP3 = nodes.find((n) => n["data-testid"] === "egress-wizard-simulate-btn").onClick();
  simDeferred.resolve({
    version: 1,
    kind: "egress_policy_preview",
    dry_run: true,
    valid: true,
    evaluated_at: NOW_ISO,
    verdict: "allow",
    reason_code: "ok",
    summary_fr: "Valide",
    summary_en: "Valid",
    checks: [],
    conflicts: [],
    normalized_destinations: [{ host: "api.github.com", port: 443, protocol: "https" }],
    read_receipt: RECEIPT,
  });
  await simP3;
  nodes = ui.render();

  inspectQueue = [
    makeInspection({ selector: { kind: "session", session_id: uuid }, head: { presence: "present", revision: 3, epoch: 2, state: "active" } }),
    // Simulate concurrent server drift to rev 4 at commit time!
    makeInspection({ selector: { kind: "session", session_id: uuid }, head: { presence: "present", revision: 4, epoch: 3, state: "active" } }),
    makeInspection({ selector: { kind: "session", session_id: uuid }, head: { presence: "present", revision: 4, epoch: 3, state: "active" } }),
  ];

  await nodes.find((n) => n["data-testid"] === "egress-wizard-next-btn").onClick();
  nodes = ui.render();
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-step-3"));
  // AUI-1768 [P1]: Step 3 recalls Session Alpha + short ref!
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-step3-target")), /Session Alpha.*réf\./);
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-step3-revision")), /rév\. 3/);

  // AUI-1769 [P1]: First confirm hits rev 4 drift -> ABORTS replaceEgressPolicy & shows drift alert!
  await nodes.find((n) => n["data-testid"] === "egress-wizard-confirm-btn").onClick();
  nodes = ui.render();
  assert.equal(replaceCalls.length, 0, "AUI-1769: drift between Step 3 preview and confirm must abort commit");
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-revision-drift"));
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-step3-revision")), /rév\. 4/);

  // Second confirm after reviewing rev 4 succeeds with expected_revision: 4!
  nodes.find((n) => n["data-testid"] === "egress-wizard-confirm-btn").onClick();
  nodes = await ui.settle();
  assert.equal(replaceCalls.length, 1);
  assert.equal(replaceCalls[0].expected_revision, 4);
  assert.equal(closed, 1);

  // AUI-1770 [P1] & AUI-1771 [P1]: Empty draft on active tenant rule -> named "Révocation", no TTL badge, danger button, honest revoke_requested toast!
  const strictUi = mountComponent("components/EgressPolicyWizardModal", "EgressPolicyWizardModal", {
    open: true,
    onClose() {},
    api,
    capabilities: null,
    existingPolicies: [makePolicy()],
    availableSessions: [],
    initialDraft: { selector: "tenant", destinations: [], ttlHours: 24 },
    onCommitted() {},
  });
  nodes = await strictUi.settle();
  const simEmpty = nodes.find((n) => n["data-testid"] === "egress-wizard-simulate-btn").onClick();
  simDeferred.resolve({
    version: 1,
    kind: "egress_policy_preview",
    dry_run: true,
    valid: true,
    evaluated_at: NOW_ISO,
    verdict: "allow",
    reason_code: "ok",
    summary_fr: "Strict",
    summary_en: "Strict",
    checks: [],
    conflicts: [],
    normalized_destinations: [],
    read_receipt: RECEIPT,
  });
  await simEmpty;
  nodes = strictUi.render();
  inspectQueue = [makeInspection(), makeInspection()];
  await nodes.find((n) => n["data-testid"] === "egress-wizard-next-btn").onClick();
  nodes = strictUi.render();
  assert.match(textOf(nodes.find((n) => n["data-testid"] === "egress-wizard-operation-kind")), /Révocation/);
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-step3-ttl"), undefined, "AUI-1770: hide TTL badge on revocation");
  const revokeConfirmBtn = nodes.find((n) => n["data-testid"] === "egress-wizard-confirm-btn");
  assert.equal(revokeConfirmBtn.variant, "danger");
  assert.match(textOf(revokeConfirmBtn), /Révoquer la règle active/);

  revokeConfirmBtn.onClick();
  nodes = await strictUi.settle();
  assert.equal(revokeCalls.length, 1);
  assert.ok(
    strictUi.toasts.some((t) => t.kind === "success" && t.msg.includes("en cours d’application")),
    "AUI-1771: must report revoke_requested as in-progress, not already revoked",
  );
});

// ===========================================================================
// 8. EgressView (ALL 5 P1s: AUI-1743, 1744, 1746, 1749, 1752 + P2/P3s)
// ===========================================================================

test("AUI-1733, AUI-1743, AUI-1744, AUI-1745, AUI-1746 [4 P1s]: EgressView server outcome=review, temp grant guard, revision-checked confirm & target-bound revokeOpId", async () => {
  const attemptsCalls = [];
  const inspectResponses = [];
  const revokePayloads = [];
  let failNextRevoke = false;

  const polA = makePolicy({ policy_id: "pol-a", session_id: "tenant", session_label: "Tenant Astérive", revision: "3" });
  const polB = makePolicy({ policy_id: "pol-b", session_id: uuid, session_label: "Session Beta", revision: "7" });

  const api = {
    egressPolicies: async () => ({ version: 1, evaluated_at: NOW_ISO, items: [polA, polB], read_receipt: RECEIPT }),
    egressSummary: async () => makeSummary(),
    resources: async () => ({ items: [], next_cursor: null }),
    egressAttempts: async (q) => {
      attemptsCalls.push(q);
      return {
        version: 1,
        evaluated_at: NOW_ISO,
        items: [makeAttempt({ attempt_id: "att-r1", outcome: "review" })],
        has_more: true,
        next_cursor: "99",
        read_receipt: RECEIPT,
      };
    },
    egressGrants: async () => ({
      version: 1,
      evaluated_at: NOW_ISO,
      items: [makeGrant({ grant_id: "tmp-1", source_kind: "temporary_grant", status: "active", can_revoke: true })],
      read_receipt: RECEIPT,
    }),
    inspectEgressPolicy: async (selector) => {
      if (inspectResponses.length > 0) return inspectResponses.shift();
      return makeInspection({
        selector,
        head: {
          presence: "present",
          revision: selector.kind === "tenant" ? 3 : 7,
          epoch: 2,
          state: "active",
        },
      });
    },
    revokeEgressPolicy: async (req) => {
      revokePayloads.push(req);
      if (failNextRevoke) {
        failNextRevoke = false;
        throw new Error("503 Gateway Timeout");
      }
      return {
        version: 1,
        operation_id: req.operation_id,
        action: "revoke",
        selector: req.selector,
        revision: req.expected_revision,
        policy_digest: "a".repeat(64),
        before_epoch: req.expected_epoch,
        after_epoch: req.expected_epoch + 1,
        state: "revoke_requested",
        event_id: uuid,
        event_seq: 20,
        event_hash: "e".repeat(64),
        received_at: NOW_ISO,
      };
    },
  };

  const ui = mountComponent("views/EgressView", "EgressView", {
    api,
    context: makeFullAdminContext(),
    capabilities: null,
    refreshSignal: 0,
  });
  let nodes = await ui.settle();

  // AUI-1733 [P1]: Switching to `pending` queries server with outcome="review", and Load More preserves outcome="review"
  nodes.find((n) => n.tag === "Tabs.Root").onValueChange("pending");
  nodes = await ui.settle();
  assert.equal(attemptsCalls[0].outcome, "review", "AUI-1733: pending tab must filter server-side by outcome=review");
  const pendingPanel = nodes.find((n) => n.tag === "EgressAttemptsPanel" && n.mode === "pending");
  await pendingPanel.onLoadMore();
  assert.equal(attemptsCalls[1].outcome, "review", "AUI-1733: load more on pending must preserve outcome=review");
  assert.equal(attemptsCalls[1].cursor, "99");

  // AUI-1743 [P1]: Calling onRevokeGrant with temporary_grant fails closed (never opens dialog or revokes policy)
  nodes.find((n) => n.tag === "Tabs.Root").onValueChange("grants");
  nodes = await ui.settle();
  const grantsPanel = nodes.find((n) => n.tag === "EgressGrantsPanel");
  grantsPanel.onRevokeGrant(makeGrant({ source_kind: "temporary_grant", grant_id: "tmp-1" }));
  nodes = ui.render();
  assert.equal(nodes.find((n) => n.dataTestId === "egress-revoke-dialog").open, false, "AUI-1743: temporary_grant must not open policy revoke dialog");

  // Back to policies: open Revoke on polA (rev 3) -> verify target & revision shown (AUI-1744) & honest wording (AUI-1745)
  nodes.find((n) => n.tag === "Tabs.Root").onValueChange("policies");
  nodes = await ui.settle();
  const revokeMenuItems = nodes.filter((n) => n["data-testid"] === "egress-revoke-btn");
  assert.equal(revokeMenuItems.length, 2);
  revokeMenuItems[0].onSelect();
  nodes = ui.render();

  const dialog = nodes.find((n) => n.dataTestId === "egress-revoke-dialog");
  assert.equal(dialog.open, true);
  assert.match(dialog.body, /demande de révocation.*En application/, "AUI-1745: honest request/enforcing wording");
  const targetSummary = nodes.find((n) => n["data-testid"] === "egress-revoke-target-summary");
  assert.match(textOf(targetSummary), /Tenant Astérive/);
  assert.match(textOf(targetSummary), /rév\. 3/);

  // AUI-1744 [P1]: Live inspection returns rev 4 instead of displayed rev 3 -> ABORTS revoke & asks re-confirmation!
  inspectResponses.push(makeInspection({ selector: { kind: "tenant" }, head: { presence: "present", revision: 4, epoch: 3, state: "active" } }));
  dialog.onConfirm();
  nodes = await ui.settle();
  assert.equal(revokePayloads.length, 0, "AUI-1744: changed revision must abort revocation");
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-revoke-revision-changed"));

  // AUI-1746 [P1]: Re-confirm rev 4 -> fails with 503 (uncertain) -> captures opA -> close & open polB -> MUST use opB !== opA!
  inspectResponses.push(makeInspection({ selector: { kind: "tenant" }, head: { presence: "present", revision: 4, epoch: 3, state: "active" } }));
  failNextRevoke = true;
  nodes.find((n) => n.dataTestId === "egress-revoke-dialog").onConfirm();
  nodes = await ui.settle();
  assert.equal(revokePayloads.length, 1);
  const opA = revokePayloads[0].operation_id;
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-revoke-uncertain-notice"));

  // Close dialog, open polB, confirm -> opB MUST differ from opA!
  nodes.find((n) => n.dataTestId === "egress-revoke-dialog").onClose();
  nodes = ui.render();
  nodes.filter((n) => n["data-testid"] === "egress-revoke-btn")[1].onSelect();
  nodes = ui.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-revoke-uncertain-notice"), undefined);
  nodes.find((n) => n.dataTestId === "egress-revoke-dialog").onConfirm();
  nodes = await ui.settle();
  assert.equal(revokePayloads.length, 2);
  const opB = revokePayloads[1].operation_id;
  assert.notEqual(opB, opA, "AUI-1746: distinct target must never inherit prior operation_id");
});

test("AUI-1748, AUI-1749 [P1], AUI-1750, AUI-1751, AUI-1752 [P1], AUI-1753, AUI-1754: EgressView error isolation, no fake empty on error, single summary read, paginated sessions, grants server filter & load-more sequence guard", async () => {
  let summaryCalls = 0;
  let failSummary = false;
  let failPending = true;
  const grantsCalls = [];
  const resourceCursors = [];
  let loadMoreDeferred = null;

  const api = {
    egressPolicies: async () => ({ version: 1, evaluated_at: NOW_ISO, items: [makePolicy()], read_receipt: RECEIPT }),
    egressSummary: async () => {
      summaryCalls += 1;
      if (failSummary) throw new Error("Summary 503");
      return makeSummary();
    },
    egressCoverage: async () => makeCoverage(),
    resources: async (cursor) => {
      resourceCursors.push(cursor);
      if (cursor === null) {
        // Page 1 has ONLY a project resource (no session!) + next_cursor -> must auto-advance!
        return {
          items: [{ resource: { kind: "project", resource_id: THIRD_UUID }, display_name: "Proj 1" }],
          next_cursor: "cur-p2",
        };
      }
      if (cursor === "cur-p2") {
        return {
          items: [{ resource: { kind: "session", resource_id: uuid }, display_name: "Session Page 2" }],
          next_cursor: "cur-p3",
        };
      }
      return {
        items: [{ resource: { kind: "session", resource_id: secondUuid }, display_name: "Session Page 3" }],
        next_cursor: null,
      };
    },
    egressGrants: async (q) => {
      grantsCalls.push(q);
      return { version: 1, evaluated_at: NOW_ISO, items: [makeGrant()], read_receipt: RECEIPT };
    },
    egressAttempts: async (q, signal) => {
      if (q.outcome === "review" && failPending) throw new Error("Pending 503");
      if (q.cursor === "c1") {
        loadMoreDeferred = deferred();
        loadMoreDeferred.signal = signal;
        return loadMoreDeferred.promise;
      }
      return {
        version: 1,
        evaluated_at: NOW_ISO,
        items: [makeAttempt({ attempt_id: "att-fresh", outcome: q.outcome ?? "allow" })],
        has_more: true,
        next_cursor: "c1",
        read_receipt: RECEIPT,
      };
    },
  };

  const ui = mountComponent("views/EgressView", "EgressView", {
    api,
    context: makeFullAdminContext(),
    capabilities: null,
    refreshSignal: 0,
  });
  let nodes = await ui.settle();

  // AUI-1752 [P1]: Auto-advanced from page 1 (project only) to page 2 (Session Page 2), status="partial", load more loads page 3 -> "ready"!
  assert.deepEqual(resourceCursors, [null, "cur-p2"]);
  const simCard = nodes.find((n) => n.tag === "EgressSimulatorCard");
  assert.equal(simCard.sessions.length, 1);
  assert.equal(simCard.sessions[0].label, "Session Page 2");
  assert.equal(simCard.sessionsStatus, "partial");
  await simCard.onLoadMoreSessions();
  nodes = ui.render();
  const simCardAfter = nodes.find((n) => n.tag === "EgressSimulatorCard");
  assert.equal(simCardAfter.sessions.length, 2);
  assert.equal(simCardAfter.sessionsStatus, "ready");

  // AUI-1751: Switching to `coverage` does NOT trigger a duplicate egressSummary call!
  const beforeCoverageSummaryCalls = summaryCalls;
  nodes.find((n) => n.tag === "Tabs.Root").onValueChange("coverage");
  nodes = await ui.settle();
  assert.equal(summaryCalls, beforeCoverageSummaryCalls, "AUI-1751: opening coverage must not duplicate egressSummary");
  // Refresh signal triggers exactly 1 summary call (not 2!)
  nodes = await ui.settle();
  const beforeRefresh = summaryCalls;
  ui.render({ refreshSignal: 1 });
  nodes = await ui.settle();
  assert.equal(summaryCalls - beforeRefresh, 1, "AUI-1751: refreshSignal on coverage must call egressSummary exactly once");

  // AUI-1750: Failed summary refresh preserves old counters WITH explicit stale warning & dedicated retry button
  failSummary = true;
  ui.render({ refreshSignal: 2 });
  nodes = await ui.settle();
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-summary-stale-alert"));
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-summary-retry-btn"));
  failSummary = false;

  // AUI-1749 [P1]: First load of `pending` fails -> error alert rendered, NO EgressAttemptsPanel (zero fake EmptyState!)
  nodes.find((n) => n.tag === "Tabs.Root").onValueChange("pending");
  nodes = await ui.settle();
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-tab-error-alert"));
  assert.equal(
    nodes.find((n) => n.tag === "EgressAttemptsPanel" && n.mode === "pending"),
    undefined,
    "AUI-1749: failed first load must not render panel/empty state",
  );

  // AUI-1748: Switching to `policies` must NOT carry `pending`'s error banner!
  nodes.find((n) => n.tag === "Tabs.Root").onValueChange("policies");
  nodes = await ui.settle();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-tab-error-alert"), undefined, "AUI-1748: error must be scoped to its tab");

  // Subsequent load of `pending` succeeds, then refresh fails -> shows error + dated stale notice!
  failPending = false;
  nodes.find((n) => n.tag === "Tabs.Root").onValueChange("pending");
  nodes = await ui.settle();
  assert.ok(nodes.find((n) => n.tag === "EgressAttemptsPanel" && n.mode === "pending"));
  failPending = true;
  ui.render({ refreshSignal: 3 });
  nodes = await ui.settle();
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-tab-error-alert"));
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-tab-stale-notice"));

  // AUI-1753: Grants status filter passes `status` to server BEFORE 100-item truncation
  nodes.find((n) => n.tag === "Tabs.Root").onValueChange("grants");
  nodes = await ui.settle();
  const grantsPanel = nodes.find((n) => n.tag === "EgressGrantsPanel");
  grantsPanel.onStatusFilterChange("expired");
  nodes = await ui.settle();
  assert.ok(grantsCalls.some((q) => q.limit === 100 && q.status === "expired"), "AUI-1753: server status filter must be sent");

  // AUI-1754: Slow loadMore in `attempts` resolving AFTER a refresh is aborted & discarded!
  nodes.find((n) => n.tag === "Tabs.Root").onValueChange("attempts");
  nodes = await ui.settle();
  const journalPanel = nodes.find((n) => n.tag === "EgressAttemptsPanel" && n.mode === "journal");
  const loadMoreP = journalPanel.onLoadMore();
  const staleLoadMore = loadMoreDeferred;
  // Trigger a fresh reload of attempts before staleLoadMore settles
  ui.render({ refreshSignal: 4 });
  nodes = await ui.settle();
  assert.equal(staleLoadMore.signal.aborted, true, "AUI-1754: refresh must abort in-flight loadMore");
  staleLoadMore.resolve({
    version: 1,
    evaluated_at: EARLIER_ISO,
    items: [makeAttempt({ attempt_id: "att-stale-page" })],
    has_more: false,
    next_cursor: null,
    read_receipt: RECEIPT,
  });
  await loadMoreP;
  nodes = ui.render();
  const afterPanel = nodes.find((n) => n.tag === "EgressAttemptsPanel" && n.mode === "journal");
  assert.ok(!afterPanel.attempts.some((a) => a.attempt_id === "att-stale-page"), "AUI-1754: stale page must not mix into refreshed traversal");
  assert.equal(afterPanel.hasMore, true, "AUI-1754: stale response must not overwrite refreshed cursor/hasMore");
});

test("AUI-1755, AUI-1756, AUI-1757, AUI-1759, AUI-1760, AUI-1761, AUI-1762: Limited RBAC tabs, honest header badge, policy pills, expand a11y/search cap & FR drawer labels", async () => {
  const noopApi = {
    egressPolicies: async () => ({ version: 1, evaluated_at: NOW_ISO, items: [], read_receipt: RECEIPT }),
    egressSummary: async () => makeSummary(),
    resources: async () => ({ items: [], next_cursor: null }),
  };

  // AUI-1755: Context with ONLY egress_grant_revoke selects `revocations` initially & explains read unavailability
  const revokeOnlyUi = mountComponent("views/EgressView", "EgressView", {
    api: noopApi,
    context: makeFullAdminContext({ egress_grant_revoke: tenantScope }),
    capabilities: null,
    refreshSignal: 0,
  });
  let nodes = await revokeOnlyUi.settle();
  assert.equal(nodes.find((n) => n.tag === "Tabs.Root").value, "revocations");
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-revocations-read-unavailable"));
  // AUI-1757: Badge must NOT claim emerald active when summary/coverage were never read!
  const badgeRevokeOnly = nodes.find((n) => n["data-testid"] === "egress-default-deny-badge");
  assert.notEqual(badgeRevokeOnly.tone, "emerald");

  // AUI-1756 & AUI-1757: Context with ZERO egress operations shows explicit explanation + amber unverified badge
  const zeroOpsUi = mountComponent("views/EgressView", "EgressView", {
    api: noopApi,
    context: makeFullAdminContext({}),
    capabilities: null,
    refreshSignal: 0,
  });
  nodes = await zeroOpsUi.settle();
  assert.ok(nodes.find((n) => n["data-testid"] === "egress-no-operations-available"));
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-default-deny-badge").tone, "amber");

  // AUI-1759, AUI-1760, AUI-1761, AUI-1762: Dense policy (12 hosts) stays capped at 8 during search, toggle has aria-expanded/controls, pills break long hosts, drawer labels 100% FR
  const longHost = `${"longsegment".repeat(8)}.api.example.org`;
  const densePolicy = makePolicy({
    destinations: Array.from({ length: 12 }, (_, i) => ({
      host: i === 0 ? longHost : `svc-${i}.api.example.org`,
      port: 443,
      protocol: "https",
    })),
  });
  const denseUi = mountComponent("views/EgressView", "EgressView", {
    api: {
      ...noopApi,
      egressPolicies: async () => ({ version: 1, evaluated_at: NOW_ISO, items: [densePolicy], read_receipt: RECEIPT }),
      egressGrants: async () => ({ version: 1, evaluated_at: NOW_ISO, items: [makeGrant()], read_receipt: RECEIPT }),
      egressAttempts: async () => ({
        version: 1,
        evaluated_at: NOW_ISO,
        items: [makeAttempt()],
        has_more: false,
        next_cursor: null,
        read_receipt: RECEIPT,
      }),
    },
    context: makeFullAdminContext(),
    capabilities: null,
    refreshSignal: 0,
  });
  nodes = await denseUi.settle();

  // AUI-1761: Search "api.example.org" matching all 12 still renders only 8 pills initially + keeps expand button!
  nodes.find((n) => n["data-testid"] === "egress-dest-search").onChange({ target: { value: "api.example.org" } });
  nodes = denseUi.render();
  assert.equal(nodes.filter((n) => n["data-testid"] === "egress-dest-pill").length, 8, "AUI-1761: search must keep 8-pill initial cap");

  // AUI-1759: Long host pill has max-w-full & break-all
  const pill0 = nodes.find((n) => n["data-testid"] === "egress-dest-pill");
  assert.ok(String(pill0.className).includes("max-w-full"));
  assert.ok(nodes.some((n) => n.tag === "span" && textOf(n) === longHost && String(n.className).includes("break-all")));

  // AUI-1760: Expand toggle sets aria-expanded & aria-controls
  const expandBtn = nodes.find((n) => n["data-testid"] === "egress-toggle-expand");
  assert.equal(expandBtn["aria-expanded"], false);
  assert.ok(expandBtn["aria-controls"]);
  expandBtn.onClick();
  nodes = denseUi.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "egress-toggle-expand")["aria-expanded"], true);
  assert.equal(nodes.filter((n) => n["data-testid"] === "egress-dest-pill").length, 12);

  // AUI-1762: Inspect drawer uses FR labels for policy, grant, and attempt
  nodes.find((n) => n["data-testid"] === "egress-inspect-btn").onClick();
  nodes = denseUi.render();
  const drawer = nodes.find((n) => n.dataTestId === "egress-inspection-drawer");
  assert.ok(drawer.techEntries.some((e) => e.label === "Sélecteur cible"));
  assert.ok(drawer.techEntries.every((e) => !/Target Selector|Default Action|Source Kind|Policy Source|Connection Failure/.test(e.label)));
});

test("AUI-1737, AUI-1747, AUI-1782: EgressView browser history (pushState/popstate + ?inspect=), mode-separated journal filters & saved wizard draft recovery", async () => {
  const prevWindow = globalThis.window;
  const listeners = new Map();
  const historyStack = [{ url: "/egress?tab=policies&inspect=policy:pol-hist-1" }];
  let historyIdx = 0;

  const mockWindow = {
    location: {
      get href() {
        return `https://guard.local${historyStack[historyIdx].url}`;
      },
      get search() {
        const u = historyStack[historyIdx].url;
        const q = u.indexOf("?");
        return q >= 0 ? u.slice(q) : "";
      },
      get pathname() {
        const u = historyStack[historyIdx].url;
        const q = u.indexOf("?");
        return q >= 0 ? u.slice(0, q) : u;
      },
      get hash() {
        return "";
      },
    },
    history: {
      pushState(_state, _title, nextUrl) {
        historyStack.splice(historyIdx + 1);
        historyStack.push({ url: String(nextUrl) });
        historyIdx = historyStack.length - 1;
      },
      replaceState(_state, _title, nextUrl) {
        historyStack[historyIdx] = { url: String(nextUrl) };
      },
    },
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchPopState(targetIdx) {
      historyIdx = targetIdx;
      for (const fn of listeners.get("popstate") ?? []) fn({});
    },
  };
  globalThis.window = mockWindow;

  try {
    const histPol = makePolicy({ policy_id: "pol-hist-1" });
    const api = {
      egressPolicies: async () => ({ version: 1, evaluated_at: NOW_ISO, items: [histPol], read_receipt: RECEIPT }),
      egressSummary: async () => makeSummary(),
      resources: async () => ({ items: [], next_cursor: null }),
      egressAttempts: async () => ({
        version: 1,
        evaluated_at: NOW_ISO,
        items: [makeAttempt({ attempt_id: "att-1", outcome: "allow" }), makeAttempt({ attempt_id: "att-2", outcome: "deny" })],
        has_more: false,
        next_cursor: null,
        read_receipt: RECEIPT,
      }),
    };

    const ui = mountComponent("views/EgressView", "EgressView", {
      api,
      context: makeFullAdminContext(),
      capabilities: null,
      refreshSignal: 0,
    });
    let nodes = await ui.settle();

    // AUI-1747: Deep-linked `?inspect=policy:pol-hist-1` auto-opens InspectionDrawer!
    assert.equal(nodes.find((n) => n.dataTestId === "egress-inspection-drawer").open, true);

    // Navigating to `attempts` pushes history entry; Back (popstate) restores `policies`!
    nodes.find((n) => n.tag === "Tabs.Root").onValueChange("attempts");
    nodes = await ui.settle();
    assert.equal(nodes.find((n) => n.tag === "Tabs.Root").value, "attempts");
    assert.match(mockWindow.location.search, /tab=attempts/);

    // AUI-1737: Set journal search -> switch to `denied` -> set denied search -> back to `attempts`: both are isolated & preserved!
    const journalPanel = nodes.find((n) => n.tag === "EgressAttemptsPanel" && n.mode === "journal");
    journalPanel.onSearchChange("github-journal");
    nodes = ui.render();
    nodes.find((n) => n.tag === "Tabs.Root").onValueChange("denied");
    nodes = await ui.settle();
    const deniedPanel = nodes.find((n) => n.tag === "EgressAttemptsPanel" && n.mode === "denied");
    assert.equal(deniedPanel.search, "", "AUI-1737: denied tab must not inherit journal search");
    deniedPanel.onSearchChange("blocked-only");
    nodes = ui.render();
    nodes.find((n) => n.tag === "Tabs.Root").onValueChange("attempts");
    nodes = await ui.settle();
    assert.equal(
      nodes.find((n) => n.tag === "EgressAttemptsPanel" && n.mode === "journal").search,
      "github-journal",
      "AUI-1737: journal search must survive tab switch",
    );

    // Popstate Back restores earlier tab
    mockWindow.dispatchPopState(0);
    nodes = await ui.settle();
    assert.equal(nodes.find((n) => n.tag === "Tabs.Root").value, "policies");

    // AUI-1782: Saving wizard draft on close surfaces recovery banner; switching tenant purges it!
    const wizardNode = nodes.find((n) => n.tag === "EgressPolicyWizardModal");
    wizardNode.onSaveDraftOnClose({
      selector: "tenant",
      destinations: [{ host: "crates.io", port: 443, protocol: "https" }],
      ttlHours: 4,
    });
    nodes = ui.render();
    assert.ok(nodes.find((n) => n["data-testid"] === "egress-wizard-saved-draft-banner"));

    // Resume opens wizard with saved draft
    nodes.find((n) => n["data-testid"] === "egress-wizard-resume-draft-btn").onClick();
    nodes = ui.render();
    assert.equal(nodes.find((n) => n.tag === "EgressPolicyWizardModal").open, true);
    assert.equal(nodes.find((n) => n.tag === "EgressPolicyWizardModal").initialDraft.destinations[0].host, "crates.io");

    // Switching context purges saved draft (tenant isolation!)
    const otherContext = {
      ...makeFullAdminContext(),
      context_id: "ctx-other-tenant",
      tenant_id: "tenant-other",
    };
    ui.render({ context: otherContext });
    nodes = await ui.settle();
    assert.equal(nodes.find((n) => n["data-testid"] === "egress-wizard-saved-draft-banner"), undefined, "AUI-1782: tenant switch must purge saved draft");
    ui.close();
  } finally {
    globalThis.window = prevWindow;
  }
});
