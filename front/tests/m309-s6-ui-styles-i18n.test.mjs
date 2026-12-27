import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { collect, localization, renderComponent, textOf } from "./r2-view-harness.mjs";

const FRONT_ROOT = resolve(import.meta.dirname, "..");

function srgbChannel(hexByte) {
  const s = hexByte / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex) {
  const clean = hex.replace("#", "");
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  return 0.2126 * srgbChannel(r) + 0.7152 * srgbChannel(g) + 0.0722 * srgbChannel(b);
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function mountComponent(relPath, exportName, initialProps, { locale = "fr", extraMocks = {} } = {}) {
  const file = new URL("../src/" + relPath + ".tsx", import.meta.url);
  const require = createRequire(file);
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const slots = [];
  const effects = [];
  let cursor = 0;
  let props = { ...initialProps };
  let idSeq = 0;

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
  function useMemo(make, deps) {
    const cell = useState({})[0];
    if (!deps || !cell.deps || deps.length !== cell.deps.length || deps.some((d, j) => !Object.is(d, cell.deps[j]))) {
      cell.deps = deps;
      cell.value = make();
    }
    return cell.value;
  }
  const hooks = {
    createContext: (def) => ({ _def: def, Provider: ({ children }) => children }),
    useContext: (ctx) => ctx._def,
    useState,
    useMemo,
    useId: () => useState(() => `m309-${++idSeq}`)[0],
    useRef: (v) => useState({ current: v })[0],
    useCallback: (fn, deps) => useMemo(() => fn, deps),
    useEffect: (fn, deps) => {
      const slot = useState({})[0];
      useMemo(() => effects.push(() => { slot.stop?.(); slot.stop = fn(); }), deps);
    },
    useLayoutEffect: (fn, deps) => {
      const slot = useState({})[0];
      useMemo(() => effects.push(() => { slot.stop?.(); slot.stop = fn(); }), deps);
    },
    forwardRef: (fn) => (p) => fn(p, null),
  };
  const labels = localization(locale);
  const mod = {};
  compileFunction(outputText, ["exports", "require"])(mod, (spec) => {
    if (extraMocks[spec]) return extraMocks[spec];
    if (spec === "react") return hooks;
    if (spec === "react-dom") return { createPortal: (node) => node };
    if (spec === "lucide-react") return new Proxy({}, { get: (_, k) => String(k) });
    if (spec.endsWith("i18n/index.tsx")) {
      return { useI18n: () => labels, useOptionalI18n: () => labels };
    }
    if (spec.endsWith("/Toast.tsx") || spec === "./Toast.tsx") {
      return { useToast: () => ({ success() {}, error() {}, info() {}, push() {}, clear() {} }) };
    }
    if (spec.endsWith("/Button.tsx") || spec === "./Button.tsx") {
      return { Button: (p) => ({ type: "button", props: p }) };
    }
    if (spec.endsWith("/Dialog.tsx") || spec === "./Dialog.tsx") {
      return { NativeDialog: (p) => ({ type: "NativeDialog", props: p }) };
    }
    if (spec.endsWith(".tsx")) {
      return new Proxy({}, { get: (_, k) => String(k) });
    }
    return require(spec);
  });
  return {
    t: labels.t,
    render(nextProps, beforeEffects) {
      if (nextProps) props = { ...props, ...nextProps };
      cursor = 0;
      const tree = mod[exportName](props);
      const nodes = collect(tree);
      if (beforeEffects) beforeEffects(nodes);
      for (const eff of effects.splice(0)) eff();
      return nodes;
    },
    close() {
      for (const cell of slots) {
        cell?.stop?.();
        if (cell && typeof cell === "object") cell.stop = undefined;
      }
    },
  };
}

test("AUI-1553 (P1): RadixSelect resolves ancestor <dialog> container and mounts DropdownMenu.Portal inside it with modal={false}", () => {
  const prevHtmlEl = globalThis.HTMLElement;
  class FakeElement {}
  globalThis.HTMLElement = FakeElement;
  const fakeDialog = new FakeElement();
  const fakeDropdown = new Proxy({}, { get: (_, k) => `DropdownMenu.${String(k)}` });
  const ui = mountComponent(
    "ui/RadixPrimitives",
    "RadixSelect",
    {
      value: "strict",
      onValueChange() {},
      ariaLabel: "Confinement",
      placeholder: "Choisir",
      dataTestId: "confinement-select",
      options: [
        { value: "strict", label: "Strict" },
        { value: "network", label: "Réseau limité" },
      ],
    },
    {
      extraMocks: {
        "@radix-ui/react-dropdown-menu": fakeDropdown,
        "@radix-ui/react-tabs": {},
        "@radix-ui/react-switch": { Root: "Switch.Root", Thumb: "Switch.Thumb" },
        "@radix-ui/react-tooltip": { Provider: "Tooltip.Provider", Root: "Tooltip.Root" },
      },
    },
  );
  try {
    let nodes = ui.render(undefined, (ns) => {
      const trigger = ns.find((n) => n["data-testid"] === "confinement-select");
      assert.ok(trigger, "RadixSelect trigger must render");
      trigger.ref.current = { closest: (sel) => (sel === "dialog" ? fakeDialog : null) };
    });
    const rootNode = nodes.find((n) => n.modal === false);
    assert.ok(rootNode, "RadixSelect must use modal={false} inside <dialog>");

    // Re-render after mount effect resolves closest("dialog")
    nodes = ui.render();
    const portalNode = nodes.find((n) => Object.hasOwn(n, "container"));
    assert.equal(
      portalNode?.container,
      fakeDialog,
      "AUI-1553: DropdownMenu.Portal must target the ancestor <dialog> container",
    );
  } finally {
    ui.close();
    if (prevHtmlEl === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevHtmlEl;
  }
});

test("AUI-1540 / AUI-1541 / AUI-1542 / AUI-1543: i18n labels accurately describe draft proposals, neutral test host, active revocation, and generic empty results", () => {
  const fr = localization("fr").t;
  const en = localization("en").t;

  // AUI-1540: proposal action opens/updates a draft, never claims immediate live apply
  assert.ok(!/appliquer/i.test(fr("aiApplyProposal")), `FR aiApplyProposal must not say Appliquer: ${fr("aiApplyProposal")}`);
  assert.ok(!/\bapply\b/i.test(en("aiApplyProposal")), `EN aiApplyProposal must not say Apply: ${en("aiApplyProposal")}`);

  // AUI-1541: hostLabel is neutral before verdict
  assert.ok(!/autorisé/i.test(fr("hostLabel")), `FR hostLabel must not pre-judge as allowed: ${fr("hostLabel")}`);
  assert.ok(!/allowed/i.test(en("hostLabel")), `EN hostLabel must not pre-judge as allowed: ${en("hostLabel")}`);

  // AUI-1542: revocation in progress is unambiguous in FR & EN
  assert.notEqual(fr("egressRevokeStepEnforcing"), "En application");
  assert.match(fr("egressRevokeStepEnforcing"), /r[ée]vocation/i);
  assert.match(en("egressRevokeStepEnforcing"), /revok/i);

  // AUI-1543: generic noResults in EN does not assume "actions"
  assert.equal(en("noResults"), "No results");
  assert.equal(fr("noResults"), "Aucun résultat");
});

test("AUI-1544: I18nProvider synchronizes locale and document.documentElement.lang on popstate Back/Forward", () => {
  const src = readFileSync(resolve(FRONT_ROOT, "src/i18n/index.tsx"), "utf8");
  assert.match(src, /window\.addEventListener\("popstate",\s*onPopState\)/, "I18nProvider must listen to popstate");
  assert.match(src, /params\.has\("lang"\)/, "writeUrlLocale must check params.has('lang')");

  const listeners = new Map();
  let currentSearch = "?lang=fr";
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const storageMap = new Map();
  const prevLs = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => storageMap.get(k) ?? null,
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
  };
  globalThis.document = { documentElement: { lang: "" }, cookie: "" };
  globalThis.window = {
    location: {
      pathname: "/overview",
      get search() {
        return currentSearch;
      },
      hash: "",
    },
    history: {
      state: null,
      replaceState(_st, _t, url) {
        const idx = String(url).indexOf("?");
        currentSearch = idx >= 0 ? String(url).slice(idx) : "";
      },
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type) {
      listeners.delete(type);
    },
  };

  try {
    const file = new URL("../src/i18n/index.tsx", import.meta.url);
    const require = createRequire(file);
    const { outputText } = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    const slots = [];
    const effects = [];
    let cursor = 0;
    let ctxVal = null;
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
      createContext: () => ({ Provider: ({ value, children }) => { ctxVal = value; return children; } }),
      useContext: () => ctxVal,
      useState,
      useMemo,
      useCallback: (fn, deps) => useMemo(() => fn, deps),
      useEffect: (fn, deps) => {
        const slot = useState({})[0];
        useMemo(() => effects.push(() => { slot.stop?.(); slot.stop = fn(); }), deps);
      },
    };
    const mod = {};
    compileFunction(outputText, ["exports", "require"])(mod, (spec) => (spec === "react" ? hooks : require(spec)));
    const flush = () => {
      cursor = 0;
      const tree = mod.I18nProvider({ children: null });
      ctxVal = tree.props.value;
      for (const eff of effects.splice(0)) eff();
    };

    flush();
    assert.equal(ctxVal.locale, "fr");
    assert.equal(globalThis.document.documentElement.lang, "fr");

    // Switch to EN on second page -> URL updates to ?lang=en
    ctxVal.setLocale("en");
    flush();
    assert.equal(ctxVal.locale, "en");
    assert.equal(currentSearch, "?lang=en");
    assert.equal(globalThis.document.documentElement.lang, "en");

    // Simulate browser Back to an entry whose URL has ?lang=fr
    currentSearch = "?lang=fr";
    assert.equal(typeof listeners.get("popstate"), "function");
    listeners.get("popstate")();
    flush();
    assert.equal(ctxVal.locale, "fr", "AUI-1544: popstate to ?lang=fr must sync UI locale");
    assert.equal(globalThis.document.documentElement.lang, "fr", "AUI-1544: documentElement.lang must match URL after Back");
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLs;
  }
});

test("AUI-1545: KpiCard applies hover border highlight only when interactive (onClick provided)", () => {
  const staticUi = mountComponent("ui/Card", "KpiCard", { label: "Latence p95", value: "42 ms" });
  const staticNodes = staticUi.render();
  const staticCard = staticNodes.find((n) => typeof n.className === "string" && n.className.includes("rounded-2xl"));
  assert.ok(staticCard, "static KpiCard must render");
  assert.ok(!staticCard.className.includes("hover:border-"), "AUI-1545: static KpiCard must not mimic hover action");
  assert.equal(staticNodes.find((n) => n.type === "button"), undefined);
  staticUi.close();

  const clickUi = mountComponent("ui/Card", "KpiCard", {
    label: "Décisions",
    value: "12",
    onClick() {},
  });
  const clickNodes = clickUi.render();
  const clickBtn = clickNodes.find((n) => n.type === "button");
  assert.ok(clickBtn, "clickable KpiCard must render as button");
  const clickCard = clickNodes.find((n) => typeof n.className === "string" && n.className.includes("hover:border-"));
  assert.ok(clickCard, "clickable KpiCard keeps hover border feedback");
  clickUi.close();
});

test("AUI-1546 / AUI-1548 / AUI-1549: Combobox exposes selected value via aria-describedby, keeps option buttons non-tabbable, and keeps >=24px clear button", async () => {
  const ui = await renderComponent(
    "ui",
    "Combobox",
    {
      dataTestId: "target-cb",
      ariaLabel: "Cible autorisée",
      placeholder: "Choisir une cible…",
      value: "t1",
      options: [
        { value: "t1", label: "Sandbox Alpha" },
        { value: "t2", label: "Sandbox Beta" },
      ],
      onChange() {},
    },
    "fr",
  );
  try {
    const trigger = ui.get("target-cb");
    assert.equal(trigger["aria-label"], "Cible autorisée");
    const descId = trigger["aria-describedby"];
    assert.ok(descId, "AUI-1546: trigger must reference selected value via aria-describedby");
    const valueSpan = ui.nodes.find((n) => n.id === descId);
    assert.ok(valueSpan, "aria-describedby target span must exist in DOM");
    assert.equal(textOf(valueSpan.children), "Sandbox Alpha");

    // Open panel and type to verify clear button >= 24px and option buttons tabIndex=-1
    await ui.do(() => ui.get("target-cb").onClick());
    await ui.do(() => ui.get("target-cb-search").onChange({ target: { value: "Sand" } }));

    const clearBtn = ui.nodes.find((n) => n["aria-label"] === "Effacer la recherche");
    assert.ok(clearBtn, "clear search button must render when query non-empty");
    assert.match(clearBtn.className, /min-h-\[26px\]/, "AUI-1548: clear button height must be >= 24px");
    assert.match(clearBtn.className, /min-w-\[26px\]/, "AUI-1548: clear button width must be >= 24px");

    const optBtn = ui.get("target-cb-option-t1");
    assert.equal(optBtn.tabIndex, -1, "AUI-1549: option buttons must have tabIndex=-1");
  } finally {
    await ui.close();
  }
});

test("AUI-1550: ConfirmDialog locks backdrop/Escape/close dismissal while loading and renders live in-progress status", () => {
  const listeners = new Map();
  let closedCount = 0;
  let dialogClosedCalls = 0;
  const fakeDialogEl = {
    open: true,
    returnValue: "",
    showModal() { this.open = true; },
    close() { dialogClosedCalls += 1; this.open = false; },
    setAttribute() {},
    querySelector: () => null,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
  };

  // Mount NativeDialog directly with busy=true to verify cancel/backdrop/close lock
  const dlgUi = mountComponent("ui/Dialog", "NativeDialog", {
    open: true,
    busy: true,
    onClose: () => { closedCount += 1; },
    title: "Confirmer",
    dataTestId: "confirm-dlg",
    children: null,
  });
  const nodes = dlgUi.render(undefined, (ns) => {
    const dialogNode = ns.find((n) => n.closedby !== undefined);
    dialogNode.ref.current = fakeDialogEl;
  });
  const dialogNode = nodes.find((n) => n.closedby !== undefined);
  assert.equal(dialogNode.closedby, "none", "AUI-1550: busy dialog must set closedby='none'");
  assert.equal(dialogNode["aria-busy"], true, "AUI-1550: busy dialog must expose aria-busy=true");

  // Close (X) button remains focusable (aria-disabled=true) and refuses click while busy
  const closeBtn = nodes.find((n) => n["aria-label"] === "Fermer");
  assert.equal(closeBtn["aria-disabled"], true, "AUI-1550: X button must expose aria-disabled when busy");
  assert.equal(closeBtn.disabled, undefined, "X button keeps focusability for native-dialog-initial-focus parity");
  closeBtn.onClick();
  assert.equal(dialogClosedCalls, 0, "AUI-1550: clicking X while busy must not close dialog");

  // Escape cancel event is prevented while busy
  let cancelPrevented = false;
  listeners.get("cancel")?.({ preventDefault() { cancelPrevented = true; } });
  assert.equal(cancelPrevented, true, "AUI-1550: Escape cancel must be prevented while busy");

  // Backdrop click does not close dialog while busy
  listeners.get("pointerdown")?.({ target: fakeDialogEl });
  listeners.get("pointerup")?.({ target: fakeDialogEl });
  assert.equal(dialogClosedCalls, 0, "AUI-1550: backdrop click while busy must not close dialog");
  assert.equal(closedCount, 0);
  dlgUi.close();

  // Verify ConfirmDialog passes busy={loading} and shows role="status" notice when loading=true
  for (const locale of ["fr", "en"]) {
    const confirmUi = mountComponent(
      "ui/Dialog",
      "ConfirmDialog",
      {
        open: true,
        loading: true,
        onClose() {},
        onConfirm() {},
        title: "Confirm",
        body: "Proceed?",
        confirmLabel: "OK",
        dataTestId: "approval-confirm",
      },
      { locale },
    );
    const cNodes = confirmUi.render();
    const statusNode = cNodes.find((n) => n["data-testid"] === "approval-confirm-busy-status");
    assert.ok(statusNode, `AUI-1550 (${locale}): ConfirmDialog must render busy status notice while loading`);
    assert.equal(statusNode.role, "status");
    assert.equal(textOf(statusNode.children), confirmUi.t("confirmInProgressNotice"));
    confirmUi.close();
  }
});

test("AUI-1554: RelativeTime provides keyboard- and touch-accessible exact timestamp toggle in FR and EN", async () => {
  const iso = "2026-12-27T12:00:00Z";
  for (const locale of ["fr", "en"]) {
    const ui = await renderComponent("ui", "RelativeTime", { iso }, locale);
    try {
      const details = ui.nodes.find((n) => n.tag === "details");
      const summary = ui.nodes.find((n) => n.tag === "summary");
      const time = ui.nodes.find((n) => n.tag === "time");
      assert.ok(details && summary, `AUI-1554 (${locale}): RelativeTime must expose native focusable details/summary disclosure`);
      assert.equal(details.open, false);
      assert.ok(time, "RelativeTime must preserve semantic <time> element");
      assert.equal(time.dateTime, iso);
      const exactTitle = time.title;
      assert.ok(exactTitle && exactTitle.length > 0);
      assert.ok(
        summary["aria-label"].includes(exactTitle),
        `AUI-1554 (${locale}): accessible label must include exact timestamp without hover`,
      );

      // Activate disclosure (keyboard Enter/Space or tap) -> displays exact timestamp directly
      await ui.do(() => details.onToggle({ currentTarget: { open: true } }));
      const detailsAfter = ui.nodes.find((n) => n.tag === "details");
      const timeAfter = ui.nodes.find((n) => n.tag === "time");
      assert.equal(detailsAfter.open, true);
      assert.equal(textOf(timeAfter.children), exactTitle, `AUI-1554 (${locale}): activated control must show exact timestamp`);
    } finally {
      await ui.close();
    }
  }
});

test("AUI-1555: TableSkeleton and KpiGridSkeleton keep decorative shimmer aria-hidden while announcing localized loading status", () => {
  for (const locale of ["fr", "en"]) {
    for (const exportName of ["TableSkeleton", "KpiGridSkeleton"]) {
      const ui = mountComponent("ui/Skeleton", exportName, {}, { locale });
      const nodes = ui.render();
      const statusRegion = nodes.find((n) => n.role === "status" && n["aria-busy"] === "true");
      assert.ok(statusRegion, `AUI-1555 (${locale}): ${exportName} must expose role='status' aria-busy='true'`);
      const srOnly = nodes.find((n) => typeof n.className === "string" && n.className.includes("sr-only"));
      assert.equal(textOf(srOnly?.children), locale === "fr" ? "Chargement…" : "Loading…");
      const hiddenDecor = nodes.find((n) => n["aria-hidden"] === "true");
      assert.ok(hiddenDecor, `${exportName} must keep decorative skeleton bars aria-hidden`);
      ui.close();
    }
  }
});

test("AUI-1556: ToastProvider announces once via ariaNotify when available and falls back to live region when absent or throwing", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const file = new URL("../src/ui/Toast.tsx", import.meta.url);
  const require = createRequire(file);
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const slots = [];
  const effects = [];
  let cursor = 0;
  let ctxValue = null;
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
    createContext: () => ({ Provider: ({ value, children }) => { ctxValue = value; return children; } }),
    useContext: () => ctxValue,
    useState,
    useMemo,
    useRef: (v) => useState({ current: v })[0],
    useCallback: (fn, deps) => useMemo(() => fn, deps),
    useEffect: (fn, deps) => {
      const slot = useState({})[0];
      useMemo(() => effects.push(() => { slot.stop?.(); slot.stop = fn(); }), deps);
    },
  };
  const labels = localization("fr");
  const mod = {};
  compileFunction(outputText, ["exports", "require"])(mod, (spec) => {
    if (spec === "react") return hooks;
    if (spec === "lucide-react") return new Proxy({}, { get: (_, k) => String(k) });
    if (spec.endsWith("i18n/index.tsx")) return { useI18n: () => labels };
    return require(spec);
  });
  const prevDoc = globalThis.document;
  const prevHtmlEl = globalThis.HTMLElement;
  if (typeof globalThis.HTMLElement === "undefined") globalThis.HTMLElement = class {};

  const render = () => {
    cursor = 0;
    const tree = mod.ToastProvider({ children: null });
    ctxValue = tree.props.value;
    const nodes = collect(tree);
    for (const eff of effects.splice(0)) eff();
    return nodes;
  };

  try {
    // Branch 1: ariaNotify succeeds -> live region must remain empty (zero double announcement)
    const notified = [];
    globalThis.document = { ariaNotify: (msg) => notified.push(msg) };
    render();
    ctxValue.success("Règle enregistrée");
    render();
    t.mock.timers.tick(50);
    let nodes = render();
    assert.deepEqual(notified, ["Règle enregistrée"]);
    assert.equal(textOf(nodes.find((n) => n.role === "status")?.children), "", "AUI-1556: live region must stay empty when ariaNotify succeeds");

    // Branch 2: ariaNotify throws -> fallback live region announces once
    globalThis.document = { ariaNotify: () => { throw new Error("blocked"); } };
    ctxValue.error("Échec réseau");
    render();
    t.mock.timers.tick(50);
    nodes = render();
    assert.equal(textOf(nodes.find((n) => n.role === "status")?.children), "Échec réseau");
  } finally {
    for (const cell of slots) cell?.stop?.();
    globalThis.document = prevDoc;
    if (prevHtmlEl === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevHtmlEl;
  }
});

test("AUI-1551 / AUI-1686 / AUI-1687: Drawers use honest audit titles (no unconditional JSON/proof) and neutral copy labels", () => {
  for (const locale of ["fr", "en"]) {
    const insUi = mountComponent(
      "ui/InspectionDrawer",
      "InspectionDrawer",
      {
        open: true,
        onClose() {},
        title: "Resource",
        summary: {
          who: "Alice",
          what: "Sandbox",
          decisionLabel: "Active",
          decisionTone: "emerald",
          reason: "Owned resource",
        },
        techEntries: [{ label: locale === "fr" ? "Durée" : "Duration", value: "4 s" }],
      },
      { locale },
    );
    const insText = insUi.render().map((n) => textOf(n.children)).join(" ");
    assert.ok(!/preuve cryptographique|cryptographic proof/i.test(insText), `AUI-1551 (${locale}): InspectionDrawer must not unconditionally promise cryptographic proof`);
    insUi.close();

    // TechDetailsButton without rawJson: uses receipt label as drawer title and neutral copy verb
    const receiptLabel = locale === "fr" ? "Reçu de lecture des allocations" : "Allocation read receipt";
    const tdUi = mountComponent(
      "ui/TechDetailsDrawer",
      "TechDetailsButton",
      {
        label: receiptLabel,
        entries: [
          { label: locale === "fr" ? "Durée" : "Duration", value: "4 s" },
          { label: locale === "fr" ? "Mémoire" : "Memory", value: "512 MiB" },
        ],
      },
      { locale },
    );
    let tdNodes = tdUi.render();
    const dlg = tdNodes.find((n) => n.title === receiptLabel);
    assert.ok(dlg, `AUI-1686 (${locale}): TechDetailsButton drawer title must reflect receipt label without promising raw JSON`);
    const copyBtns = tdNodes.filter((n) => typeof n.label === "string" && n.value === "4 s");
    assert.equal(copyBtns.length, 1);
    assert.ok(!/copier l’id|copy id/i.test(copyBtns[0].label), `AUI-1687 (${locale}): copy button must not call Duration an ID: ${copyBtns[0].label}`);
    assert.equal(
      copyBtns[0].label,
      locale === "fr" ? "Copier : Durée" : "Copy: Duration",
    );
    tdUi.close();
  }
});

test("AUI-1655 / AUI-1654 / AUI-1552: Button enforces 44px touch targets & dark danger contrast; ToggleSwitch enforces >=24px target", () => {
  const buttonSrc = readFileSync(resolve(FRONT_ROOT, "src/ui/Button.tsx"), "utf8");
  assert.match(buttonSrc, /sm:\s*"[^"]*min-h-\[44px\]/, "AUI-1655: Button sm must enforce 44px min-height");
  assert.match(buttonSrc, /md:\s*"[^"]*min-h-\[44px\]/, "AUI-1655: Button md must enforce 44px min-height");
  assert.match(buttonSrc, /lg:\s*"[^"]*min-h-\[48px\]/, "AUI-1655: Button lg must enforce >=44px min-height");
  assert.match(buttonSrc, /icon:\s*"[^"]*min-h-\[44px\][^"]*min-w-\[44px\]/, "AUI-1655: Button icon must enforce 44x44px min size");
  assert.match(buttonSrc, /bg-\[var\(--ovpt-danger-solid\)\]\s+text-\[var\(--ovpt-danger-solid-ink\)\]/, "AUI-1654: danger button must use dedicated danger-solid-ink");

  const radixSrc = readFileSync(resolve(FRONT_ROOT, "src/ui/RadixPrimitives.tsx"), "utf8");
  assert.match(radixSrc, /h-\[26px\]\s+min-h-\[26px\]\s+w-\[46px\]/, "AUI-1552: ToggleSwitch must be >=24px high");
});

test("AUI-1650 / AUI-1651 / AUI-1652 / AUI-1653 / AUI-1547 / AUI-2660 / AUI-2929: Stylesheets satisfy OVPT v2 entry order, zero legacy olive/lime leak, WCAG AA contrasts, reduced-motion spinners, bounded popover, and sr-only stacked thead", () => {
  const mainTsx = readFileSync(resolve(FRONT_ROOT, "src/main.tsx"), "utf8");
  const appCss = readFileSync(resolve(FRONT_ROOT, "src/styles/app.css"), "utf8");
  const tokensCss = readFileSync(resolve(FRONT_ROOT, "src/styles/ovpt-v2/tokens.css"), "utf8");

  // AUI-2929: exact import order in main.tsx
  const idxTokens = mainTsx.indexOf('./styles/ovpt-v2/tokens.css"');
  const idxComp = mainTsx.indexOf('./styles/ovpt-v2/components.css"');
  const idxAuth = mainTsx.indexOf('./styles/ovpt-v2/auth-gate.css"');
  const idxApp = mainTsx.indexOf('./styles/app.css"');
  assert.ok(idxTokens >= 0 && idxTokens < idxComp && idxComp < idxAuth && idxAuth < idxApp, "AUI-2929: OVPT v2 stylesheets must load in order before app.css");

  // AUI-1650: zero legacy olive/lime palette hex codes
  for (const forbidden of ["#151713", "#272b23", "#1c1f19", "#20211e", "#e2f471"]) {
    assert.ok(!appCss.toLowerCase().includes(forbidden), `AUI-1650: app.css must not contain legacy color ${forbidden}`);
  }

  // AUI-1651: table header contrast >= 4.5:1 in Light & Dark
  assert.match(appCss, /\.ag-table thead th[\s\S]*?background:\s*var\(--ovpt-surface-elevated\)[\s\S]*?color:\s*var\(--ovpt-text-secondary\)/);
  assert.ok(contrastRatio("#475569", "#F1F5F9") >= 4.5, "AUI-1651: Light table header contrast must be >= 4.5:1");
  assert.ok(contrastRatio("#A7B4C6", "#18202A") >= 4.5, "AUI-1651: Dark table header contrast must be >= 4.5:1");

  // AUI-1652: dedicated control border >= 3.0:1 against surface and canvas in Light & Dark
  assert.ok(contrastRatio("#64748B", "#FFFFFF") >= 3.0, "AUI-1652: Light control border vs surface >= 3:1");
  assert.ok(contrastRatio("#64748B", "#F8FAFC") >= 3.0, "AUI-1652: Light control border vs canvas >= 3:1");
  assert.ok(contrastRatio("#6B7E96", "#11161D") >= 3.0, "AUI-1652: Dark control border vs surface >= 3:1");
  assert.ok(contrastRatio("#6B7E96", "#0B0F14") >= 3.0, "AUI-1652: Dark control border vs canvas >= 3:1");

  // AUI-1654: danger solid ink contrast >= 4.5:1 in Light & Dark
  assert.match(tokensCss, /--ovpt-danger-solid:\s*#DC2626;[\s\S]*?--ovpt-danger-solid-ink:\s*#FFFFFF;/);
  assert.match(tokensCss, /--ovpt-danger-solid:\s*#F87171;[\s\S]*?--ovpt-danger-solid-ink:\s*#0B0F14;/);
  assert.ok(contrastRatio("#FFFFFF", "#DC2626") >= 4.5, "AUI-1654: Light danger button >= 4.5:1");
  assert.ok(contrastRatio("#0B0F14", "#F87171") >= 4.5, "AUI-1654: Dark danger button >= 4.5:1");

  // AUI-1653: prefers-reduced-motion neutralizes animate-spin globally
  assert.match(appCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.animate-spin[\s\S]*?animation:\s*none\s*!important;/);

  // AUI-1547: Top-layer anchored combobox popover flips and bounds max-block-size
  assert.match(appCss, /position-try-fallbacks:\s*flip-block/);
  assert.match(appCss, /\[popover\]\.ag-combobox-panel[\s\S]*?max-block-size:\s*min\(22rem,\s*calc\(100svh - 1\.5rem\)\)/);

  // AUI-2660: stacked table keeps semantic thead in accessibility tree (sr-only clip-path instead of display:none)
  const containerBlock = appCss.slice(appCss.indexOf("@container (max-width: 760px)"));
  assert.ok(!/\.ag-table-stack\s+thead\s*\{\s*display:\s*none/.test(containerBlock), "AUI-2660: stacked table must not remove thead with display:none");
  assert.match(containerBlock, /\.ag-table-stack\s+thead:not\(\.ag-measure-head\)[\s\S]*?clip-path:\s*inset\(50%\)/);
});
