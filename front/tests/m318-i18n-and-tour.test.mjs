// M318 Phase 2 — Permanent Blocking CI Tests for Extensible i18n (FR/EN/N) & OvptGuidedTour.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { compileFunction } from "node:vm";
import ts from "typescript";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_LOCALE,
  MESSAGES,
  SUPPORTED_LOCALES,
  SUPPORTED_LOCALE_CODES,
  formatDateForLocale,
  formatNumberForLocale,
  getLocaleDefinition,
  getNextLocaleCode,
  interpolateMessage,
  isSupportedLocale,
  normalizeLocaleCode,
  pickLocalizedValue,
  translateMessage,
} from "../src/i18n/locales/index.ts";
import {
  LOCALE_STORAGE_KEY,
  detectBrowserLocale,
  readStoredLocale,
  writeStoredLocale,
} from "../src/router.ts";
import {
  TOUR_STORAGE_PREFIX,
  TOUR_STORAGE_SUFFIX,
  getTourStorageKey,
  isTourCompleted,
  setTourCompleted,
  shouldAutoStartTour,
} from "../src/components/tour/tour-types.ts";
import {
  AI_GUARD_TOUR_PRODUCT_KEY,
  buildAiGuardTourSteps,
} from "../src/components/tour/ai-guard-tour-steps.ts";
import {
  resolveOvptSuiteContext,
} from "../src/components/suite/ovptSuiteContext.ts";
import {
  OVPT_LOCALE_COOKIE,
  appendUiLocalesParam,
  buildLocaleCookieHeader,
  readLocaleCookie,
  resolveParentCookieDomain,
  writeLocaleCookie,
} from "../src/i18n/ovptLocaleCookie.ts";

const FRONT_ROOT = resolve(import.meta.dirname, "..");
const SRC_ROOT = join(FRONT_ROOT, "src");

function extractPlaceholders(value) {
  const matches = new Set();
  for (const m of value.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}|\{([a-zA-Z0-9_]+)\}/g)) {
    matches.add(m[1] ?? m[2]);
  }
  return [...matches].sort();
}

function listTsFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) listTsFiles(full, out);
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. i18n CI Guard: Strict Key Parity, Zero Empty Strings, Exact Placeholder Parity
// ---------------------------------------------------------------------------

test("M318 CI i18n: strict key parity, non-empty strings, and exact {{...}} placeholder parity across all SUPPORTED_LOCALES", () => {
  assert.ok(SUPPORTED_LOCALES.length >= 2, "SUPPORTED_LOCALES must declare at least FR and EN");
  assert.equal(DEFAULT_LOCALE, "fr", "Default locale without explicit preference must be fr");
  assert.deepEqual(
    SUPPORTED_LOCALE_CODES,
    SUPPORTED_LOCALES.map((entry) => entry.code),
  );

  const baseline = SUPPORTED_LOCALES[0];
  const baselineKeys = Object.keys(baseline.messages).sort();
  assert.ok(baselineKeys.length >= 2000, `Expected full migrated dictionary, got ${baselineKeys.length} keys`);

  for (const entry of SUPPORTED_LOCALES) {
    assert.ok(entry.code && entry.label && entry.nativeLabel && entry.htmlLang && entry.dir, `Complete metadata for ${entry.code}`);
    assert.equal(MESSAGES[entry.code], entry.messages, `MESSAGES[${entry.code}] matches SUPPORTED_LOCALES entry`);

    const keys = Object.keys(entry.messages).sort();
    const missing = baselineKeys.filter((k) => !(k in entry.messages));
    const extra = keys.filter((k) => !(k in baseline.messages));
    assert.deepEqual(missing, [], `Missing keys in ${entry.code}: ${missing.slice(0, 10).join(", ")}`);
    assert.deepEqual(extra, [], `Extra keys in ${entry.code}: ${extra.slice(0, 10).join(", ")}`);

    for (const key of baselineKeys) {
      const val = entry.messages[key];
      assert.equal(typeof val, "string", `${entry.code}.${key} must be a string`);
      assert.ok(val.trim().length > 0, `${entry.code}.${key} must not be empty`);

      const basePh = extractPlaceholders(baseline.messages[key]);
      const curPh = extractPlaceholders(val);
      assert.deepEqual(
        curPh,
        basePh,
        `Placeholder mismatch for "${key}" between ${baseline.code} (${basePh.join(",")}) and ${entry.code} (${curPh.join(",")})`,
      );
    }
  }

  // Every tour step key must exist across all SUPPORTED_LOCALES
  const allSteps = buildAiGuardTourSteps({ hasPersonalSessionsAccess: true });
  for (const step of allSteps) {
    for (const entry of SUPPORTED_LOCALES) {
      assert.ok(entry.messages[step.titleKey], `Missing ${step.titleKey} in ${entry.code}`);
      assert.ok(entry.messages[step.bodyKey], `Missing ${step.bodyKey} in ${entry.code}`);
      if (step.hintKey) {
        assert.ok(entry.messages[step.hintKey], `Missing ${step.hintKey} in ${entry.code}`);
      }
    }
  }

  assert.ok(existsSync(join(SRC_ROOT, "i18n", "README-I18N.md")), "src/i18n/README-I18N.md must exist");
});

// ---------------------------------------------------------------------------
// 2. i18n CI Guard: Zero hardcoded locale === "fr" / isFr conditionals in front/src/
// ---------------------------------------------------------------------------

test("M318 CI i18n: ZERO hardcoded locale === 'fr' / 'en' / isFr / lang === 'fr' conditionals in front/src/", () => {
  const files = listTsFiles(SRC_ROOT);
  assert.ok(files.length >= 80, `Expected full front/src tree, scanned ${files.length} files`);

  const forbiddenPatterns = [
    /(?:locale|localeRef\.current|lang|language)\s*(?:===|!==|==|!=)\s*["'](fr|en)["']/g,
    /["'](fr|en)["']\s*(?:===|!==|==|!=)\s*(?:locale|localeRef\.current|lang|language)/g,
    /\bisFr\b/g,
    /\bisEn\b/g,
  ];

  const violations = [];
  for (const file of files) {
    const rel = file.slice(FRONT_ROOT.length + 1);
    const content = readFileSync(file, "utf8");
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      for (const rx of forbiddenPatterns) {
        rx.lastIndex = 0;
        if (rx.test(line)) {
          violations.push(`${rel}:${i + 1}: ${line.trim()}`);
        }
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found forbidden hardcoded FR/EN conditionals in front/src/:\n${violations.join("\n")}`,
  );
});

// ---------------------------------------------------------------------------
// 3. i18n Extensibility (3rd Simulated Locale `de`), Fallbacks, Formatters & Storage
// ---------------------------------------------------------------------------

test("M318 i18n extensibility: 3rd simulated locale (de), fallback chain (active -> en -> fr -> key), Intl formatters, and legacy storage migration", () => {
  const deLocale = {
    code: "de",
    label: "DE",
    nativeLabel: "Deutsch",
    htmlLang: "de",
    dir: "ltr",
    intlTag: "de-DE",
    decimalSeparator: ",",
    thousandsSeparator: ".",
    pluralZeroIsSingular: false,
    messages: {
      signInTitle: "Sichere Anmeldung",
      currentLanguage: "Aktive Sprache: {{lang}}",
      emptyOverride: "",
    },
  };
  const extended = [...SUPPORTED_LOCALES, deLocale];

  assert.equal(isSupportedLocale("fr"), true);
  assert.equal(isSupportedLocale("EN"), true);
  assert.equal(isSupportedLocale("de"), false);
  assert.equal(isSupportedLocale("de", extended), true);
  assert.equal(isSupportedLocale(null), false);

  assert.equal(normalizeLocaleCode("fr-FR"), "fr");
  assert.equal(normalizeLocaleCode("en_US"), "en");
  assert.equal(normalizeLocaleCode("de-AT", extended), "de");
  assert.equal(normalizeLocaleCode("   "), null);
  assert.equal(normalizeLocaleCode("-"), null);
  assert.equal(normalizeLocaleCode("ja-JP", extended), null);
  assert.equal(normalizeLocaleCode(42), null);

  assert.equal(getLocaleDefinition("en").intlTag, "en-US");
  assert.equal(getLocaleDefinition("unknown").code, "fr");
  assert.equal(getLocaleDefinition("de", extended).nativeLabel, "Deutsch");
  assert.equal(getLocaleDefinition("missing", extended).code, "fr");
  assert.equal(getLocaleDefinition("missing", []).code, "fr");

  assert.equal(getNextLocaleCode("fr", extended), "en");
  assert.equal(getNextLocaleCode("en", extended), "de");
  assert.equal(getNextLocaleCode("de", extended), "fr");
  assert.equal(getNextLocaleCode("fr", []), "fr");

  assert.equal(interpolateMessage("Hello {{name}} ({count}) {{keep}}", { name: "Ada", count: 3 }), "Hello Ada (3) {{keep}}");
  assert.equal(interpolateMessage("Plain"), "Plain");

  // Fallback chain: active (de) -> en -> fr -> key
  assert.equal(translateMessage("de", "signInTitle", undefined, extended), "Sichere Anmeldung");
  assert.equal(translateMessage("de", "currentLanguage", { lang: "DE" }, extended), "Aktive Sprache: DE");
  assert.equal(translateMessage("de", "signOut", undefined, extended), "Sign out");
  assert.equal(translateMessage("de", "nonexistent.key", undefined, extended), "nonexistent.key");
  // Empty string in active locale falls back to en -> fr -> key
  const frOnlyRegistry = [
    { ...SUPPORTED_LOCALES[0], messages: { onlyFr: "Uniquement FR" } },
    { ...SUPPORTED_LOCALES[1], messages: {} },
    deLocale,
  ];
  assert.equal(translateMessage("de", "onlyFr", undefined, frOnlyRegistry), "Uniquement FR");
  assert.equal(translateMessage("de", "emptyOverride", undefined, frOnlyRegistry), "emptyOverride");

  // Intl formatters
  const formattedDate = formatDateForLocale("2026-06-15T10:30:00Z", "de", { year: "numeric", timeZone: "UTC" }, extended);
  assert.equal(formattedDate, "2026");
  assert.equal(formatDateForLocale("not-a-date", "fr"), "not-a-date");
  assert.equal(formatDateForLocale(new Date("2026-06-15T00:00:00Z"), "en", { year: "numeric", timeZone: "UTC" }), "2026");
  assert.match(formatNumberForLocale(12345, "en"), /12,345/);
  assert.match(formatNumberForLocale(12345, "de", undefined, extended), /12\.345/);

  // pickLocalizedValue fallback: active -> en -> fr
  assert.equal(pickLocalizedValue("de", { fr: "FR", en: "EN", de: "DE" }), "DE");
  assert.equal(pickLocalizedValue("de", { fr: "FR", en: "EN" }), "EN");
  assert.equal(pickLocalizedValue("de", { fr: "FR" }), "FR");

  // detectBrowserLocale & unified ovpt.locale + legacy storage migration (no cross-subdomain cookie)
  assert.equal(detectBrowserLocale(["fr-CA", "en-US"]), "fr");
  assert.equal(detectBrowserLocale(["ja-JP", "en-GB"]), "en");
  assert.equal(detectBrowserLocale(["ja-JP"]), null);
  assert.equal(detectBrowserLocale([]), null);
  assert.equal(detectBrowserLocale(null), null);

  const mem = new Map();
  const storage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => { mem.set(k, v); },
    removeItem: (k) => { mem.delete(k); },
  };
  mem.set("hector.ui.lang", "en");
  assert.equal(readStoredLocale("fr", { search: "", hash: "", cookie: "", storage }), "en");
  mem.clear();
  mem.set("ovpt-language", "en");
  assert.equal(readStoredLocale("fr", { search: "", hash: "", cookie: "", storage }), "en");
  mem.clear();
  let writtenCookie = "";
  writeStoredLocale("en", { storage, writeCookie: (c) => { writtenCookie = c; } });
  assert.equal(mem.get(LOCALE_STORAGE_KEY), "en");
  assert.match(writtenCookie, /ovpt_lang=en/);
  assert.equal(
    readStoredLocale("fr", { search: "", hash: "", cookie: `${OVPT_LOCALE_COOKIE}=fr`, storage }),
    "fr",
    "SUITE-B02 cross-subdomain ovpt_locale cookie takes precedence over stale localStorage",
  );
});

// ---------------------------------------------------------------------------
// 4. Lightweight Real-DOM Transpiled Harness for I18nProvider, LanguageSelector, AuthGate, OvptGuidedTour
// ---------------------------------------------------------------------------

function createMiniDom() {
  const listeners = new Map();
  class MiniElement {
    constructor(tagName, nodeType = 1) {
      this.nodeName = tagName.toUpperCase();
      this.tagName = this.nodeName;
      this.localName = tagName.toLowerCase();
      this.nodeType = nodeType;
      this.childNodes = [];
      this.parentNode = null;
      this.attrs = {};
      this.raw = "";
      this.className = "";
      this.lang = "";
      this.dir = "";
      this.namespaceURI = "http://www.w3.org/1999/xhtml";
      this._rect = { top: 80, left: 120, width: 220, height: 48, right: 340, bottom: 128 };
      this._styleProps = new Map();
      this.style = {
        setProperty: (k, v) => this._styleProps.set(k, String(v)),
        removeProperty: (k) => this._styleProps.delete(k),
        getPropertyValue: (k) => this._styleProps.get(k) ?? "",
      };
      this._listeners = new Map();
    }
    get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
    get firstChild() { return this.childNodes[0] ?? null; }
    get lastChild() { return this.childNodes.at(-1) ?? null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return this.parentNode.childNodes[idx + 1] ?? null;
    }
    get textContent() {
      return this.raw + this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(val) {
      this.raw = String(val);
      this.childNodes = [];
    }
    get nodeValue() { return this.raw; }
    set nodeValue(val) { this.raw = String(val); }
    appendChild(child) { return this.insertBefore(child, null); }
    insertBefore(child, before) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = before ? this.childNodes.indexOf(before) : this.childNodes.length;
      this.childNodes.splice(idx < 0 ? this.childNodes.length : idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    setAttribute(name, value) {
      this.attrs[name] = String(value);
      if (name === "class") this.className = String(value);
    }
    removeAttribute(name) { delete this.attrs[name]; }
    getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; }
    hasAttribute(name) { return name in this.attrs; }
    getBoundingClientRect() { return this._rect; }
    scrollIntoView() {}
    focus() { doc.activeElement = this; }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    matches(selector) {
      const attrMatch = /^\[([a-zA-Z0-9_-]+)(?:=["']([^"']+)["'])?\]$/.exec(selector.trim());
      if (attrMatch) {
        const [, attr, expected] = attrMatch;
        if (!(attr in this.attrs)) return false;
        return expected === undefined ? true : this.attrs[attr] === expected;
      }
      if (selector.startsWith("#")) return this.attrs.id === selector.slice(1);
      return this.localName === selector.toLowerCase();
    }
    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 1) {
            if (c.matches(selector)) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    addEventListener(type, fn) {
      const set = this._listeners.get(type) ?? new Set();
      set.add(fn);
      this._listeners.set(type, set);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    dispatchEvent(evt) {
      evt.target = evt.target ?? this;
      const set = this._listeners.get(evt.type);
      if (set) for (const fn of [...set]) fn(evt);
      return true;
    }
  }

  const doc = new MiniElement("#document", 9);
  const html = new MiniElement("html");
  const body = new MiniElement("body");
  html.appendChild(body);
  doc.appendChild(html);
  doc.documentElement = html;
  doc.body = body;
  doc.activeElement = body;
  doc.createElement = (tag) => {
    const el = new MiniElement(tag);
    el.ownerDocument = doc;
    return el;
  };
  doc.createElementNS = (ns, tag) => {
    const el = new MiniElement(tag);
    el.namespaceURI = ns;
    el.ownerDocument = doc;
    return el;
  };
  doc.createTextNode = (txt) => {
    const el = new MiniElement("#text", 3);
    el.raw = String(txt);
    el.ownerDocument = doc;
    return el;
  };
  doc.getElementById = (id) => doc.querySelector(`#${id}`);

  const storageMap = new Map();
  const localStorage = {
    getItem: (k) => storageMap.get(k) ?? null,
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: (k) => { storageMap.delete(k); },
    clear: () => { storageMap.clear(); },
  };

  const win = {
    document: doc,
    localStorage,
    innerWidth: 1280,
    innerHeight: 800,
    location: { pathname: "/overview", search: "", hash: "", protocol: "https:" },
    history: { state: null, replaceState: () => {}, pushState: () => {} },
    HTMLIFrameElement: class {},
    matchMedia: () => ({ matches: true }),
    setTimeout,
    clearTimeout,
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(evt) {
      const set = listeners.get(evt.type);
      if (set) for (const fn of [...set]) fn(evt);
    },
  };
  doc.defaultView = win;

  return { doc, win, body, html, localStorage, storageMap, MiniElement };
}

function loadTsxModule(relPath, extraMocks = {}) {
  const file = new URL(`../src/${relPath}`, import.meta.url);
  const req = createRequire(file);
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const mod = {};
  compileFunction(outputText, ["exports", "require"])(mod, (spec) => {
    if (extraMocks[spec]) return extraMocks[spec];
    if (spec === "react") return React;
    if (spec === "react/jsx-runtime") return req("react/jsx-runtime");
    if (spec === "react-dom") return { createPortal: (node) => node };
    if (spec === "lucide-react") {
      return new Proxy({}, { get: (_, name) => (props) => React.createElement("span", { "data-icon": String(name), ...props }) });
    }
    if (spec === "@radix-ui/react-dropdown-menu") {
      return {
        Root: ({ children }) => React.createElement("div", { "data-radix-dropdown": "root" }, children),
        Trigger: ({ children }) => children,
        Portal: ({ children }) => children,
        Content: ({ children, sideOffset: _so, align: _al, ...rest }) =>
          React.createElement("div", { role: "menu", ...rest }, children),
        Item: ({ children, onSelect, ...rest }) =>
          React.createElement("button", { type: "button", role: "menuitem", onClick: () => onSelect?.(), ...rest }, children),
      };
    }
    return req(spec);
  });
  return mod;
}

test("M318 DOM i18n: LanguageSelector shows ACTIVE locale, lists all SUPPORTED_LOCALES (+3rd locale), and switches DOM FR <-> EN without reload", async () => {
  const dom = createMiniDom();
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLs = globalThis.localStorage;
  const prevAct = globalThis.IS_REACT_ACT_ENVIRONMENT;

  globalThis.window = dom.win;
  globalThis.document = dom.doc;
  globalThis.localStorage = dom.localStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  try {
    const i18nMod = loadTsxModule("i18n/index.tsx");
    const langSelMod = loadTsxModule("components/LanguageSelector.tsx", {
      "../i18n/index.tsx": i18nMod,
    });
    const authGateMod = loadTsxModule("components/ovpt-v2/AuthGate.tsx", {
      "../BrandMark.tsx": { BrandMark: () => React.createElement("span", null, "OVPT") },
    });

    function Harness({ customLocales }) {
      return React.createElement(
        i18nMod.I18nProvider,
        { locales: customLocales },
        React.createElement(Inner),
      );
    }
    function Inner() {
      const { locale, t } = i18nMod.useI18n();
      return React.createElement(
        "div",
        null,
        React.createElement(langSelMod.LanguageSelector, { "data-testid": "header-lang-toggle" }),
        React.createElement("p", { "data-testid": "live-title" }, t("signInTitle")),
        React.createElement(authGateMod.AuthGate, { state: "unauthenticated", locale }),
      );
    }

    const container = dom.doc.createElement("div");
    dom.body.appendChild(container);
    const root = createRoot(container);

    // 1. Default FR -> switch to EN -> switch back to FR
    await act(async () => {
      root.render(React.createElement(Harness, { customLocales: SUPPORTED_LOCALES }));
    });
    assert.equal(dom.html.lang, "fr");
    assert.equal(dom.html.dir, "ltr");
    const trigger = container.querySelector('[data-testid="header-lang-toggle"]');
    assert.ok(trigger, "LanguageSelector trigger rendered");
    assert.equal(trigger.getAttribute("data-active-locale"), "fr");
    assert.ok(trigger.textContent.includes("FR"), `Trigger must show active language FR, got: ${trigger.textContent}`);
    assert.equal(container.querySelector('[data-testid="live-title"]').textContent, "Connexion sécurisée");
    assert.ok(container.textContent.includes("Connexion à votre espace"), "AuthGate renders FR copy");

    // Click English option
    const enOption = container.querySelector('[data-testid="header-lang-toggle-option-en"]');
    assert.ok(enOption && enOption.textContent.includes("English"));
    await act(async () => {
      enOption._listeners.get("click")?.forEach((fn) => fn({ type: "click" }));
      enOption.dispatchEvent({ type: "click", bubbles: true });
    });
    // Note: React synthetic events don't fire on MiniElement without native Event; invoke via React fiber props
    const findProps = (el) => Object.entries(el).find(([k]) => k.startsWith("__reactProps"))?.[1];
    await act(async () => {
      findProps(enOption)?.onClick?.();
    });

    assert.equal(dom.html.lang, "en", "document.documentElement.lang switches dynamically to en");
    assert.equal(dom.localStorage.getItem(LOCALE_STORAGE_KEY), "en", "Unified ovpt.locale persisted");
    assert.equal(trigger.getAttribute("data-active-locale"), "en");
    assert.ok(trigger.textContent.includes("EN"), `Trigger must show active language EN, got: ${trigger.textContent}`);
    assert.equal(container.querySelector('[data-testid="live-title"]').textContent, "Secure Sign In");
    assert.ok(container.textContent.includes("Sign in to your workspace"), "AuthGate switches dynamically to EN");

    // 2. Simulated 3rd locale (DE) automatically appears in LanguageSelector without modifying component
    const deLocales = [
      ...SUPPORTED_LOCALES,
      {
        code: "de",
        label: "DE",
        nativeLabel: "Deutsch",
        htmlLang: "de",
        dir: "ltr",
        intlTag: "de-DE",
        decimalSeparator: ",",
        thousandsSeparator: ".",
        pluralZeroIsSingular: false,
        messages: { ...SUPPORTED_LOCALES[1].messages, signInTitle: "Sichere Anmeldung" },
      },
    ];
    await act(async () => {
      root.render(React.createElement(Harness, { customLocales: deLocales }));
    });
    const deOption = container.querySelector('[data-testid="header-lang-toggle-option-de"]');
    assert.ok(deOption && deOption.textContent.includes("Deutsch"), "3rd locale Deutsch rendered automatically");
    await act(async () => {
      findProps(deOption)?.onClick?.();
    });
    assert.equal(dom.html.lang, "de");
    assert.equal(container.querySelector('[data-testid="live-title"]').textContent, "Sichere Anmeldung");

    await act(async () => { root.unmount(); });
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLs;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevAct;
  }
});

// ---------------------------------------------------------------------------
// 5. OvptGuidedTour Unit & Integration Tests (Persistence, E2E Guard, Reactive Triggers, FR/EN)
// ---------------------------------------------------------------------------

test("M318 OvptGuidedTour: persistence, role isolation, ?tour=off/?tour=on, and non-blocking navigator.webdriver guard", () => {
  const dom = createMiniDom();
  const prevWin = globalThis.window;
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  globalThis.window = dom.win;
  const setWebdriver = (val) => {
    Object.defineProperty(globalThis, "navigator", {
      value: { webdriver: val },
      configurable: true,
      writable: true,
    });
  };

  try {
    assert.equal(getTourStorageKey("ai-guard"), `${TOUR_STORAGE_PREFIX}ai-guard${TOUR_STORAGE_SUFFIX}`);
    assert.equal(getTourStorageKey("ai-guard", "admin"), "ovpt.tour.ai-guard.admin.v1.completed");

    setWebdriver(false);
    assert.equal(isTourCompleted("ai-guard"), false);
    assert.equal(shouldAutoStartTour("ai-guard", false, "admin"), true);

    // Role isolation: completing personal tour does NOT block admin tour
    setTourCompleted("ai-guard", true, "personal");
    assert.equal(dom.localStorage.getItem("ovpt.tour.ai-guard.v1.completed"), "true");
    assert.equal(isTourCompleted("ai-guard", "personal"), true);
    assert.equal(isTourCompleted("ai-guard", "admin"), false);
    assert.equal(shouldAutoStartTour("ai-guard", false, "personal"), false);
    assert.equal(shouldAutoStartTour("ai-guard", false, "admin"), true);

    // Completing admin marks both done; clearing resets
    setTourCompleted("ai-guard", true, "admin");
    assert.equal(isTourCompleted("ai-guard", "admin"), true);
    assert.equal(shouldAutoStartTour("ai-guard", false, "admin"), false);

    setTourCompleted("ai-guard", false, "admin");
    setTourCompleted("ai-guard", false, "personal");
    assert.equal(isTourCompleted("ai-guard"), false);

    // Base key alone (manual suppression) blocks all roles
    setTourCompleted("ai-guard", true);
    assert.equal(isTourCompleted("ai-guard", "admin"), true);
    assert.equal(isTourCompleted("ai-guard", "personal"), true);
    setTourCompleted("ai-guard", false);

    // Conflicting modal blocks auto-start
    assert.equal(shouldAutoStartTour("ai-guard", true, "admin"), false);

    // E2E safety: navigator.webdriver === true suppresses auto-start UNLESS ?tour=on
    setWebdriver(true);
    dom.win.location.search = "";
    dom.win.location.hash = "";
    assert.equal(shouldAutoStartTour("ai-guard", false, "admin"), false);

    dom.win.location.search = "?tour=on";
    assert.equal(shouldAutoStartTour("ai-guard", false, "admin"), true);

    dom.win.location.search = "?tour=off";
    setWebdriver(false);
    assert.equal(shouldAutoStartTour("ai-guard", false, "admin"), false);

    dom.win.location.search = "";
    dom.win.location.hash = "#overview?tour=on";
    setWebdriver(true);
    assert.equal(shouldAutoStartTour("ai-guard", false, "admin"), true);

    // Throwing localStorage fails safely without crashing
    dom.win.localStorage = {
      getItem() { throw new Error("quota"); },
      setItem() { throw new Error("quota"); },
      removeItem() { throw new Error("quota"); },
    };
    assert.equal(isTourCompleted("ai-guard"), false);
    assert.doesNotThrow(() => setTourCompleted("ai-guard", true));
    assert.doesNotThrow(() => setTourCompleted("ai-guard", false));

    // SSR guard (window undefined)
    globalThis.window = undefined;
    assert.equal(shouldAutoStartTour("ai-guard"), false);
  } finally {
    globalThis.window = prevWin;
    if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
  }
});

test("M318 OvptGuidedTour: role-filtered steps, Next/Prev/Esc/Skip, reactive click & route & selector triggers, and FR/EN rendering", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dom = createMiniDom();
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLs = globalThis.localStorage;
  const prevRo = globalThis.ResizeObserver;
  const prevMo = globalThis.MutationObserver;
  const prevAct = globalThis.IS_REACT_ACT_ENVIRONMENT;

  let moCallback = null;
  globalThis.window = dom.win;
  globalThis.document = dom.doc;
  globalThis.localStorage = dom.localStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.MutationObserver = class {
    constructor(cb) { moCallback = cb; }
    observe() {}
    disconnect() {}
  };

  try {
    // Role-based step counts
    const adminSteps = buildAiGuardTourSteps().filter((s) => !s.roles || s.roles.includes("all") || s.roles.includes("admin"));
    const personalNoSess = buildAiGuardTourSteps({ hasPersonalSessionsAccess: false }).filter(
      (s) => !s.roles || s.roles.includes("all") || s.roles.includes("personal"),
    );
    const personalWithSess = buildAiGuardTourSteps({ hasPersonalSessionsAccess: true }).filter(
      (s) => !s.roles || s.roles.includes("all") || s.roles.includes("personal"),
    );
    assert.equal(adminSteps.length, 7, "Admin tour has 7 steps (6 governance + OVPT Suite final step)");
    assert.equal(personalNoSess.length, 2, "Personal T0 tour has 2 steps without missing sessions tab");
    assert.equal(personalWithSess.length, 3, "Personal tour with session access includes sessions tab");
    assert.equal(adminSteps.at(-1).id, "shared-suite-ovpt");
    assert.equal(personalNoSess.at(-1).id, "shared-suite-ovpt");

    const tourMod = loadTsxModule("components/tour/OvptGuidedTour.tsx");
    const findProps = (el) => Object.entries(el).find(([k]) => k.startsWith("__reactProps"))?.[1];

    // Mount target elements in DOM
    const targetA = dom.doc.createElement("button");
    targetA.setAttribute("data-tour", "step-a");
    dom.body.appendChild(targetA);
    const targetB = dom.doc.createElement("button");
    targetB.setAttribute("data-tour", "step-b");
    dom.body.appendChild(targetB);

    const customSteps = [
      {
        id: "step-click",
        target: '[data-tour="step-a"]',
        titleKey: "tour.steps.adminSimulator.title",
        bodyKey: "tour.steps.adminSimulator.body",
        hintKey: "tour.steps.adminSimulator.hint",
        placement: "bottom",
        reactiveTrigger: { type: "click" },
      },
      {
        id: "step-route",
        target: '[data-tour="step-b"]',
        titleKey: "tour.steps.adminEgressRules.title",
        bodyKey: "tour.steps.adminEgressRules.body",
        hintKey: "tour.steps.adminEgressRules.hint",
        placement: "top",
        reactiveTrigger: { type: "route", match: "/egress" },
      },
      {
        id: "step-selector",
        titleKey: "tour.steps.sharedSuiteOvpt.title",
        bodyKey: "tour.steps.sharedSuiteOvpt.body",
        hintKey: "tour.steps.sharedSuiteOvpt.hint",
        placement: "center",
        reactiveTrigger: { type: "selector", selector: '[data-tour="appeared"]' },
      },
    ];

    let closed = 0;
    let completed = 0;
    const container = dom.doc.createElement("div");
    dom.body.appendChild(container);
    const root = createRoot(container);

    const renderTour = async ({ isOpen = true, locale = "fr", currentRoute = "/overview" } = {}) => {
      await act(async () => {
        root.render(
          React.createElement(tourMod.OvptGuidedTour, {
            productKey: AI_GUARD_TOUR_PRODUCT_KEY,
            steps: customSteps,
            activeRole: "admin",
            isOpen,
            onClose: () => { closed += 1; },
            onComplete: () => { completed += 1; },
            t: (key, params) => translateMessage(locale, key, params),
            currentRoute,
          }),
        );
      });
    };

    // 1. Open in FR -> spotlight & step counter rendered
    await renderTour({ isOpen: true, locale: "fr", currentRoute: "/overview" });
    assert.ok(container.querySelector('[data-testid="ovpt-guided-tour"]'));
    assert.equal(container.querySelector('[data-testid="ovpt-tour-step-badge"]').textContent, "Étape 1 / 3");
    assert.equal(container.querySelector('[data-testid="ovpt-tour-title"]').textContent, "Simuler une action à blanc");
    assert.ok(container.querySelector('[data-testid="ovpt-tour-spotlight"]'), "Spotlight rendered for visible target");

    // 2. Switch to EN live -> copy updates
    await renderTour({ isOpen: true, locale: "en", currentRoute: "/overview" });
    assert.equal(container.querySelector('[data-testid="ovpt-tour-step-badge"]').textContent, "Step 1 of 3");
    assert.equal(container.querySelector('[data-testid="ovpt-tour-title"]').textContent, "Dry-run action simulator");

    // 3. Reactive click trigger on targetA auto-advances to step 2
    await act(async () => {
      dom.doc.dispatchEvent({ type: "click", target: targetA });
    });
    assert.equal(
      container.querySelector('[data-testid="ovpt-tour-hint"]').textContent,
      "Action detected — advancing…",
    );
    await act(async () => {
      t.mock.timers.tick(250);
    });
    assert.equal(container.querySelector('[data-testid="ovpt-tour-popover"]').getAttribute("data-step-id"), "step-route");

    // 4. Previous button returns to step 1, then ArrowRight advances back to step 2
    const prevBtn = container.querySelector('[data-testid="ovpt-tour-prev"]');
    assert.ok(prevBtn, "Previous button visible on step 2");
    await act(async () => { findProps(prevBtn).onClick(); });
    assert.equal(container.querySelector('[data-testid="ovpt-tour-popover"]').getAttribute("data-step-id"), "step-click");

    await act(async () => {
      dom.win.dispatchEvent({ type: "keydown", key: "ArrowRight", target: dom.body, preventDefault() {} });
    });
    assert.equal(container.querySelector('[data-testid="ovpt-tour-popover"]').getAttribute("data-step-id"), "step-route");

    // 5. Reactive route trigger (/overview -> /egress) auto-advances to step 3
    await renderTour({ isOpen: true, locale: "en", currentRoute: "/egress" });
    await act(async () => {
      t.mock.timers.tick(250);
    });
    assert.equal(container.querySelector('[data-testid="ovpt-tour-popover"]').getAttribute("data-step-id"), "step-selector");
    assert.equal(container.querySelector('[data-testid="ovpt-tour-next"]').textContent, "Finish");

    // 6. Reactive selector trigger (MutationObserver) finishes tour & persists localStorage
    const appeared = dom.doc.createElement("div");
    appeared.setAttribute("data-tour", "appeared");
    dom.body.appendChild(appeared);
    await act(async () => {
      moCallback?.();
      t.mock.timers.tick(250);
    });
    assert.equal(completed, 1, "Tour onComplete invoked on final step");
    assert.equal(closed, 1, "Tour onClose invoked on final step");
    assert.equal(dom.localStorage.getItem("ovpt.tour.ai-guard.v1.completed"), "true");

    // 7. Reopen and press Escape to skip
    await renderTour({ isOpen: false, locale: "fr" });
    assert.equal(container.querySelector('[data-testid="ovpt-guided-tour"]'), null);
    await renderTour({ isOpen: true, locale: "fr" });
    assert.equal(container.querySelector('[data-testid="ovpt-tour-popover"]').getAttribute("data-step-id"), "step-click");
    await act(async () => {
      dom.win.dispatchEvent({ type: "keydown", key: "Escape", target: dom.body, preventDefault() {} });
    });
    assert.equal(closed, 2, "Escape closes tour cleanly");

    await act(async () => { root.unmount(); });
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLs;
    globalThis.ResizeObserver = prevRo;
    globalThis.MutationObserver = prevMo;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevAct;
  }
});

// ---------------------------------------------------------------------------
// 6. Structural Invariants: Header Utility Order, Zero Inline Styles, Seau A Alignment
// ---------------------------------------------------------------------------

test("M318 Header & Seau A invariants: canonical utility order (Guide -> Language -> Theme -> Account), [data-tour-trigger], and zero inline style={{}}", () => {
  const appSrc = readFileSync(join(SRC_ROOT, "App.tsx"), "utf8");
  const headerBlock = appSrc.slice(appSrc.indexOf("<header "), appSrc.indexOf("</header>"));

  const idxTour = headerBlock.indexOf('data-testid="header-tour-btn"');
  const idxLang = headerBlock.indexOf('data-testid="header-lang-toggle"');
  const idxTheme = headerBlock.indexOf('data-testid="header-theme-toggle"');
  const idxIdentity = headerBlock.indexOf('data-testid="header-identity-trigger"');

  assert.ok(idxTour > 0, "Header must include header-tour-btn");
  assert.ok(headerBlock.includes('data-tour-trigger="true"'), "Header tour button must expose data-tour-trigger='true'");
  assert.ok(
    idxTour < idxLang && idxLang < idxTheme && idxTheme < idxIdentity,
    "Header right utility zone must preserve canonical order: Guide -> Language -> Theme -> Account",
  );

  // Zero inline JSX style={{}} in all new TSX files
  for (const rel of [
    "components/LanguageSelector.tsx",
    "components/tour/OvptGuidedTour.tsx",
    "components/suite/OvptAppSwitcher.tsx",
  ]) {
    const src = readFileSync(join(SRC_ROOT, rel), "utf8");
    assert.doesNotMatch(src, /\bstyle=\{\{/, `${rel} must never use inline style={{}}`);
  }

  // SUITE-B01 + AIG-B02: OvptAppSwitcher mounted in decluttered suite utility group right before Guide/Language/Theme
  const idxSwitcher = headerBlock.indexOf("<OvptAppSwitcher");
  assert.ok(idxSwitcher > 0 && idxSwitcher < idxTour, "OvptAppSwitcher must precede Guide/Language/Theme in header");
  assert.ok(headerBlock.includes('data-testid="header-suite-utilities"'), "AIG-B02: suite utilities grouped cleanly");
  assert.ok(headerBlock.includes('data-testid="identity-menu-signout-btn"'), "AIG-B02: sign-out also consolidated in identity menu");

  // AIG-B01: EgressView organizes its 7 sub-views into 3 clear business poles
  const egressSrc = readFileSync(join(SRC_ROOT, "views", "EgressView.tsx"), "utf8");
  assert.ok(egressSrc.includes('data-testid="egress-poles-nav"'), "AIG-B01: 3-pole navigation rendered in EgressView");
  assert.ok(
    egressSrc.includes('egress.pole.policies') &&
      egressSrc.includes('egress.pole.traffic') &&
      egressSrc.includes('egress.pole.coverage'),
    "AIG-B01: all 3 business poles use i18n keys",
  );
  // Zero hardcoded URLs in ovptSuiteContext.ts or ovptLocaleCookie.ts
  for (const rel of ["components/suite/ovptSuiteContext.ts", "i18n/ovptLocaleCookie.ts"]) {
    const src = readFileSync(join(SRC_ROOT, rel), "utf8");
    assert.doesNotMatch(src, /https?:\/\/[a-z0-9.-]*ovpt\.ai/i, `${rel} must contain ZERO hardcoded ovpt.ai URLs`);
    assert.doesNotMatch(src, /https?:\/\/[a-z0-9.-]*k8s\.home\.arpa/i, `${rel} must contain ZERO hardcoded homelab URLs`);
  }

  // Every [data-tour="..."] referenced by buildAiGuardTourSteps exists in production TSX sources
  const allTsxText = listTsFiles(SRC_ROOT)
    .filter((f) => f.endsWith(".tsx"))
    .map((f) => readFileSync(f, "utf8"))
    .join("\n");
  for (const step of buildAiGuardTourSteps({ hasPersonalSessionsAccess: true })) {
    const match = /data-tour="([^"]+)"/.exec(step.target ?? "");
    assert.ok(match, `Step ${step.id} should specify a data-tour selector`);
    const attrVal = match[1];
    const present =
      allTsxText.includes(`data-tour="${attrVal}"`) ||
      (attrVal.startsWith("nav-") && allTsxText.includes('data-tour={`nav-${item.id}`}'));
    assert.ok(present, `DOM attribute data-tour="${attrVal}" for step ${step.id} must exist in front/src/`);
  }
});

// ---------------------------------------------------------------------------
// 7. SUITE-B01: Dynamic OVPT Suite URL Resolution Matrix + OvptAppSwitcher
// ---------------------------------------------------------------------------

test("M318 SUITE-B01: dynamic URL resolution matrix (cloud.demo, airgap.demo, dev/qa cloud & airgap, standalone, custom, localhost) with strict airgap & demo ops isolation", () => {
  // 1. Public Cloud Demo (ai-guard.cloud.demo.ovpt.ai) -> 6 cloud apps + portal, NEVER ops-console
  const cloudDemo = resolveOvptSuiteContext({
    currentApp: "ai-guard",
    location: { protocol: "https:", hostname: "ai-guard.cloud.demo.ovpt.ai", port: "" },
  });
  assert.equal(cloudDemo.lane, "cloud");
  assert.equal(cloudDemo.isPublicDemo, true);
  assert.equal(cloudDemo.isLocalhost, false);
  assert.equal(cloudDemo.portalUrl, "https://demo.ovpt.ai");
  assert.equal(cloudDemo.byId["ai-guard"], "https://ai-guard.cloud.demo.ovpt.ai");
  assert.equal(cloudDemo.byId.unleash, "https://unleash.cloud.demo.ovpt.ai");
  assert.equal(cloudDemo.byId.aifm, "https://aifm.cloud.demo.ovpt.ai");
  assert.equal(cloudDemo.byId["ops-console"], undefined, "Ops Console MUST NEVER be exposed on *.demo.*");
  assert.equal(cloudDemo.apps.length, 6);
  assert.equal(cloudDemo.apps.find((a) => a.id === "ai-guard")?.current, true);

  // 2. Public Airgap Demo (ai-guard.airgap.demo.ovpt.ai) -> 6 airgap apps ONLY, zero cloud link, zero ops-console
  const airgapDemo = resolveOvptSuiteContext({
    currentApp: "ai-guard",
    location: { protocol: "https:", hostname: "ai-guard.airgap.demo.ovpt.ai", port: "" },
  });
  assert.equal(airgapDemo.lane, "airgap");
  assert.equal(airgapDemo.isPublicDemo, true);
  assert.equal(airgapDemo.portalUrl, "https://demo.ovpt.ai");
  assert.equal(airgapDemo.byId["ops-console"], undefined);
  assert.ok(airgapDemo.apps.every((a) => a.url.includes(".airgap.demo.ovpt.ai") && !a.url.includes(".cloud.")));

  // 3. Standalone Pattern A (dam.standalone.demo.ovpt.ai) -> strictly DAM + Scribe
  const standaloneDemo = resolveOvptSuiteContext({
    currentApp: "dam",
    location: { protocol: "https:", hostname: "dam.standalone.demo.ovpt.ai", port: "" },
  });
  assert.equal(standaloneDemo.lane, "standalone");
  assert.deepEqual(standaloneDemo.apps.map((a) => a.id), ["dam", "scribe"]);

  // 4. DEV Cloud (ai-guard.dev.k8s.home.arpa) -> 6 cloud apps + ops.dev.k8s.home.arpa
  const devCloud = resolveOvptSuiteContext({
    currentApp: "ai-guard",
    location: { protocol: "https:", hostname: "ai-guard.dev.k8s.home.arpa", port: "" },
  });
  assert.equal(devCloud.lane, "cloud");
  assert.equal(devCloud.isPublicDemo, false);
  assert.equal(devCloud.byId.unleash, "https://unleash.dev.k8s.home.arpa");
  assert.equal(devCloud.byId["ops-console"], "https://ops.dev.k8s.home.arpa");
  assert.equal(devCloud.apps.length, 7);

  // 5. DEV Airgap (ai-guard-airgap.dev.k8s.home.arpa) -> 6 *-airgap apps + ops, zero cloud link
  const devAirgap = resolveOvptSuiteContext({
    currentApp: "ai-guard",
    location: { protocol: "https:", hostname: "ai-guard-airgap.dev.k8s.home.arpa", port: "" },
  });
  assert.equal(devAirgap.lane, "airgap");
  assert.equal(devAirgap.byId.unleash, "https://unleash-airgap.dev.k8s.home.arpa");
  assert.equal(devAirgap.byId["ops-console"], "https://ops.dev.k8s.home.arpa");

  // 6. QA Cloud & QA Airgap & QA DAM Standalone
  const qaCloud = resolveOvptSuiteContext({
    currentApp: "ai-guard",
    location: { protocol: "https:", hostname: "ai-guard.qa.k8s.home.arpa", port: "8443" },
  });
  assert.equal(qaCloud.byId.aifm, "https://aifm.qa.k8s.home.arpa:8443");
  assert.equal(qaCloud.byId["ops-console"], "https://ops.qa.k8s.home.arpa:8443");

  const qaAirgap = resolveOvptSuiteContext({
    currentApp: "ai-guard",
    location: { protocol: "https:", hostname: "ai-guard-airgap.qa.k8s.home.arpa", port: "" },
  });
  assert.equal(qaAirgap.lane, "airgap");
  assert.equal(qaAirgap.byId.hector, "https://hector-airgap.qa.k8s.home.arpa");

  const qaStandalone = resolveOvptSuiteContext({
    currentApp: "dam",
    location: { protocol: "https:", hostname: "dam-standalone.qa.k8s.home.arpa", port: "" },
  });
  assert.equal(qaStandalone.lane, "standalone");
  assert.equal(qaStandalone.byId.scribe, "https://scribe-dam-standalone.qa.k8s.home.arpa");

  const customStandalone = resolveOvptSuiteContext({
    currentApp: "scribe",
    location: { protocol: "https:", hostname: "scribe-standalone.acme.corp", port: "" },
  });
  assert.equal(customStandalone.byId.scribe, "https://scribe-standalone.acme.corp");

  // 7. Custom enterprise domains (Pattern A with ops-console + Pattern B unrecognized prefix with overrides)
  const customEnterprise = resolveOvptSuiteContext({
    currentApp: "ai-guard",
    location: { protocol: "https", hostname: "ai-guard.cloud.acme.corp", port: "" },
  });
  assert.equal(customEnterprise.isPublicDemo, false);
  assert.equal(customEnterprise.byId["ops-console"], "https://ops.acme.corp");
  assert.equal(customEnterprise.portalUrl, "https://acme.corp");

  const customUnrecognized = resolveOvptSuiteContext({
    currentApp: "ai-guard",
    location: { protocol: "https:", hostname: "portal-custom.demo.acme.corp", port: "" },
    overrides: {
      unleash: "https://unleash.acme.corp/",
      "ops-console": "https://ops.acme.corp",
      portal: "javascript:alert(1)",
      dam: "   ",
      scribe: "not-a-url",
    },
  });
  assert.equal(customUnrecognized.byId.unleash, "https://unleash.acme.corp");
  assert.equal(customUnrecognized.byId["ops-console"], undefined, "Demo root still blocks ops-console override");
  assert.equal(customUnrecognized.portalUrl, null, "javascript: override rejected");

  // 8. Localhost & IPv4 & IPv6 — zero invented domains, explicit overrides only
  const localEmpty = resolveOvptSuiteContext({
    currentApp: "ai-guard",
    location: { protocol: "http:", hostname: "127.0.0.1", port: "4173" },
  });
  assert.equal(localEmpty.isLocalhost, true);
  assert.deepEqual(localEmpty.apps, []);
  assert.equal(localEmpty.portalUrl, null);

  const localWithOverride = resolveOvptSuiteContext({
    currentApp: "ai-guard",
    location: { protocol: "http:", hostname: "[::1]", port: "5173" },
    overrides: { unleash: "http://localhost:3000", portal: "http://localhost:8080" },
  });
  assert.equal(localWithOverride.isLocalhost, true);
  assert.equal(localWithOverride.byId.unleash, "http://localhost:3000");
  assert.equal(localWithOverride.portalUrl, "http://localhost:8080");

  // SSR / default fallback when window is undefined
  const ssrCtx = resolveOvptSuiteContext({ currentApp: "ai-guard" });
  assert.equal(ssrCtx.isLocalhost, true);
});

test("M318 SUITE-B01 DOM: OvptAppSwitcher opens 3x3 menu, lists resolved apps + portal link, and closes on Escape / outside click", async () => {
  const dom = createMiniDom();
  dom.win.location = { protocol: "https:", hostname: "ai-guard.cloud.demo.ovpt.ai", port: "", pathname: "/overview", search: "", hash: "" };
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevAct = globalThis.IS_REACT_ACT_ENVIRONMENT;

  globalThis.window = dom.win;
  globalThis.document = dom.doc;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  try {
    const switcherMod = loadTsxModule("components/suite/OvptAppSwitcher.tsx");
    const findProps = (el) => Object.entries(el).find(([k]) => k.startsWith("__reactProps"))?.[1];

    const container = dom.doc.createElement("div");
    dom.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        React.createElement(switcherMod.OvptAppSwitcher, {
          currentApp: "ai-guard",
          t: (k, p) => translateMessage("fr", k, p),
        }),
      );
    });

    const trigger = container.querySelector('[data-testid="ovpt-app-switcher-trigger"]');
    assert.ok(trigger, "OvptAppSwitcher trigger rendered on cloud.demo.ovpt.ai");
    assert.equal(container.querySelector('[data-testid="ovpt-app-switcher-menu"]'), null);

    await act(async () => { findProps(trigger).onClick(); });
    const menu = container.querySelector('[data-testid="ovpt-app-switcher-menu"]');
    assert.ok(menu, "App Switcher menu opened");
    assert.ok(menu.textContent.includes("Suite OVPT"));
    assert.ok(menu.querySelector('[data-testid="ovpt-suite-app-ai-guard"]'));
    assert.ok(menu.querySelector('[data-testid="ovpt-suite-app-unleash"]'));
    assert.equal(menu.querySelector('[data-testid="ovpt-suite-app-ops-console"]'), null, "Ops Console absent on demo");
    const portalLink = menu.querySelector('[data-testid="ovpt-suite-portal-link"]');
    assert.equal(portalLink.getAttribute("href"), "https://demo.ovpt.ai");

    // Escape closes menu
    await act(async () => {
      dom.doc.dispatchEvent({ type: "keydown", key: "Escape" });
    });
    assert.equal(container.querySelector('[data-testid="ovpt-app-switcher-menu"]'), null);

    // Reopen and click outside closes menu
    await act(async () => { findProps(trigger).onClick(); });
    assert.ok(container.querySelector('[data-testid="ovpt-app-switcher-menu"]'));
    await act(async () => {
      dom.doc.dispatchEvent({ type: "mousedown", target: dom.body });
    });
    assert.equal(container.querySelector('[data-testid="ovpt-app-switcher-menu"]'), null);

    await act(async () => { root.unmount(); });
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevAct;
  }
});

// ---------------------------------------------------------------------------
// 8. SUITE-B02: Dynamic Cross-Subdomain Locale Cookie & OIDC ui_locales
// ---------------------------------------------------------------------------

test("M318 SUITE-B02: dynamic parent cookie domain, SameSite=Lax + Secure on HTTPS, cookie read fallback, and OIDC ui_locales", () => {
  assert.equal(resolveParentCookieDomain("ai-guard.cloud.demo.ovpt.ai"), ".demo.ovpt.ai");
  assert.equal(resolveParentCookieDomain("dam.airgap.acme.corp"), ".acme.corp");
  assert.equal(resolveParentCookieDomain("ai-guard.qa.k8s.home.arpa"), ".qa.k8s.home.arpa");
  assert.equal(resolveParentCookieDomain("ai-guard-airgap.dev.k8s.home.arpa"), ".dev.k8s.home.arpa");
  assert.equal(resolveParentCookieDomain("localhost"), null);
  assert.equal(resolveParentCookieDomain("sub.localhost"), null);
  assert.equal(resolveParentCookieDomain("127.0.0.1"), null);
  assert.equal(resolveParentCookieDomain("::1"), null);
  assert.equal(resolveParentCookieDomain("example.com"), null);
  assert.equal(resolveParentCookieDomain(""), null);

  const httpsHeader = buildLocaleCookieHeader("en", { hostname: "ai-guard.cloud.demo.ovpt.ai", protocol: "https:" });
  assert.equal(httpsHeader, "ovpt_locale=en; Path=/; Max-Age=31536000; SameSite=Lax; Domain=.demo.ovpt.ai; Secure");

  const localHeader = buildLocaleCookieHeader("fr", { hostname: "127.0.0.1", protocol: "http:" });
  assert.equal(localHeader, "ovpt_locale=fr; Path=/; Max-Age=31536000; SameSite=Lax");

  assert.equal(readLocaleCookie("foo=1; ovpt_lang=fr; ovpt_locale=en"), "en");
  assert.equal(readLocaleCookie("foo=1; ovpt_lang=fr"), "fr");
  assert.equal(readLocaleCookie("badcookie; empty=; ovpt_locale=%E0%A4%A"), "%E0%A4%A");
  assert.equal(readLocaleCookie(""), null);

  // writeLocaleCookie writes to document.cookie and handles throwing setter safely
  const prevDoc = globalThis.document;
  let written = "";
  try {
    globalThis.document = {
      get cookie() { return written; },
      set cookie(v) { written = v; },
    };
    writeLocaleCookie("en", { hostname: "ai-guard.qa.k8s.home.arpa", protocol: "https:" });
    assert.match(written, /ovpt_locale=en/);
    assert.match(written, /Domain=\.qa\.k8s\.home\.arpa/);
    assert.match(written, /Secure/);
    assert.equal(readLocaleCookie(), "en");

    // Empty locale or throwing setter never crashes
    writeLocaleCookie("", { hostname: "ai-guard.qa.k8s.home.arpa", protocol: "https:" });
    globalThis.document = {
      get cookie() { return ""; },
      set cookie(_v) { throw new Error("blocked"); },
    };
    assert.doesNotThrow(() => writeLocaleCookie("fr", { hostname: "localhost", protocol: "http:" }));
  } finally {
    globalThis.document = prevDoc;
  }

  // OIDC ui_locales injection preserves existing params and does not overwrite explicit ui_locales
  assert.equal(
    appendUiLocalesParam("https://sso.demo.ovpt.ai/realms/ovpt/auth?client_id=ai-guard&state=abc", "en"),
    "https://sso.demo.ovpt.ai/realms/ovpt/auth?client_id=ai-guard&state=abc&ui_locales=en",
  );
  assert.equal(
    appendUiLocalesParam("https://sso.demo.ovpt.ai/auth?ui_locales=fr", "en"),
    "https://sso.demo.ovpt.ai/auth?ui_locales=fr",
  );
  assert.equal(appendUiLocalesParam("", "en"), "");
  assert.equal(appendUiLocalesParam("http://[invalid", "en"), "http://[invalid");
});

// ---------------------------------------------------------------------------
// 9. AIG-B01: EgressView 3-Pole Grouping Mapping & Sub-View Access
// ---------------------------------------------------------------------------

test("M318 AIG-B01: EgressView groups all 7 sub-views cleanly into 3 business poles without losing any tab", () => {
  const egressMod = loadTsxModule("views/EgressView.tsx", {
    "../ui/RadixPrimitives.tsx": { Tabs: { Root: "Tabs.Root", List: "Tabs.List", Trigger: "Tabs.Trigger", Content: "Tabs.Content" }, DropdownMenu: {} },
    "../ui/Card.tsx": { Card: "Card", CardHeader: "CardHeader" },
    "../ui/Badge.tsx": { Badge: "Badge" },
    "../ui/Button.tsx": { Button: "Button" },
    "../ui/EmptyState.tsx": { EmptyState: "EmptyState" },
    "../ui/Skeleton.tsx": { TableSkeleton: "TableSkeleton" },
    "../ui/Dialog.tsx": { ConfirmDialog: "ConfirmDialog" },
    "../ui/RelativeTime.tsx": { RelativeTime: "RelativeTime" },
    "../ui/InspectionDrawer.tsx": { InspectionDrawer: "InspectionDrawer" },
    "../ui/Toast.tsx": { useToast: () => ({ success() {}, error() {}, info() {} }) },
    "../components/EgressPolicyWizardModal.tsx": { EgressPolicyWizardModal: "EgressPolicyWizardModal" },
    "../components/egress/EgressSimulatorCard.tsx": { EgressSimulatorCard: "EgressSimulatorCard" },
    "../components/egress/EgressCoveragePanel.tsx": { EgressCoveragePanel: "EgressCoveragePanel" },
    "../components/egress/EgressGrantsPanel.tsx": { EgressGrantsPanel: "EgressGrantsPanel" },
    "../components/egress/EgressAttemptsPanel.tsx": { EgressAttemptsPanel: "EgressAttemptsPanel" },
    "../i18n/index.tsx": { useI18n: () => ({ locale: "fr", t: (k, p) => translateMessage("fr", k, p) }) },
  });

  assert.deepEqual(Object.keys(egressMod.EGRESS_POLE_TABS), ["policies", "traffic", "coverage"]);
  const flattened = Object.values(egressMod.EGRESS_POLE_TABS).flat().sort();
  assert.deepEqual(flattened, ["attempts", "coverage", "denied", "grants", "pending", "policies", "revocations"]);

  assert.equal(egressMod.resolveEgressPole("policies"), "policies");
  assert.equal(egressMod.resolveEgressPole("grants"), "policies");
  assert.equal(egressMod.resolveEgressPole("revocations"), "policies");
  assert.equal(egressMod.resolveEgressPole("pending"), "traffic");
  assert.equal(egressMod.resolveEgressPole("attempts"), "traffic");
  assert.equal(egressMod.resolveEgressPole("denied"), "traffic");
  assert.equal(egressMod.resolveEgressPole("coverage"), "coverage");
});
