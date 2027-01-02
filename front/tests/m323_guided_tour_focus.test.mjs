import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { compileFunction } from "node:vm";
import ts from "typescript";
import React, { act, useState } from "react";
import { buildAiGuardTourSteps } from "../src/components/tour/ai-guard-tour-steps.ts";
import { translateMessage } from "../src/i18n/locales/index.ts";

// jsdom is a test-only dependency. No network or external service is accessed.
const local = createRequire(import.meta.url);
const { JSDOM } = local("jsdom");
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://example.invalid/",
  pretendToBeVisual: true,
});
const { window } = dom;
const { document } = window;
for (const name of [
  "window",
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "HTMLButtonElement",
  "DocumentFragment",
  "MutationObserver",
  "CustomEvent",
  "Event",
  "EventTarget",
  "KeyboardEvent",
  "MouseEvent",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
]) {
  Object.defineProperty(globalThis, name, {
    value: window[name],
    configurable: true,
    writable: true,
  });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
HTMLElement.prototype.scrollIntoView = () => {};
globalThis.ResizeObserver = window.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

const { createRoot } = await import("react-dom/client");
test.after(() => window.close());

const moduleCache = new Map();
function loadTsx(path) {
  const url = path instanceof URL ? path : new URL("../src/" + path + ".tsx", import.meta.url);
  if (moduleCache.has(url.href)) return moduleCache.get(url.href);
  const exportsObj = {};
  moduleCache.set(url.href, exportsObj);
  const require = createRequire(url);
  const code = ts.transpileModule(readFileSync(url, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  const evaluate = compileFunction(code, ["exports", "require"], { filename: fileURLToPath(url) });
  evaluate(exportsObj, (id) => {
    if (id.endsWith(".tsx")) return loadTsx(new URL(id, url));
    if (id.endsWith(".css")) return {};
    return require(id);
  });
  return exportsObj;
}

const { OvptGuidedTour, matchesStepRole } = loadTsx("components/tour/OvptGuidedTour");
const pause = () => new Promise((resolve) => setImmediate(resolve));
async function flush(fn) {
  await act(async () => {
    fn?.();
    await pause();
    await pause();
  });
}

const labels = (key, params) => translateMessage("fr", key, params);
const steps = buildAiGuardTourSteps({ hasPersonalSessionsAccess: false });

async function mountHost(t) {
  const container = document.createElement("main");
  document.body.appendChild(container);
  const root = createRoot(container);
  let setOpenExternal = null;
  let completedCount = 0;

  function Host() {
    const [open, setOpen] = useState(false);
    setOpenExternal = setOpen;
    return React.createElement(
      "div",
      null,
      React.createElement(
        "button",
        {
          type: "button",
          "data-testid": "tour-trigger-primary",
          onClick: () => setOpen(true),
        },
        "Aide",
      ),
      React.createElement(
        "button",
        {
          type: "button",
          "data-testid": "tour-trigger-secondary",
          onClick: () => setOpen(true),
        },
        "Relancer",
      ),
      React.createElement(OvptGuidedTour, {
        productKey: "ai-guard",
        activeRole: "personal",
        steps,
        isOpen: open,
        onClose: () => setOpen(false),
        onComplete: () => {
          completedCount += 1;
        },
        t: labels,
        currentRoute: "/workspaces",
      }),
    );
  }

  let closed = false;
  const cleanup = async () => {
    if (closed) return;
    closed = true;
    await flush(() => root.unmount());
    container.remove();
  };
  t.after(cleanup);
  await flush(() => root.render(React.createElement(Host)));

  const find = (id) => document.querySelector(`[data-testid="${id}"]`);
  const get = (id) => {
    const el = find(id);
    assert.ok(el, `expected element ${id}`);
    return el;
  };
  const openFrom = async (triggerId = "tour-trigger-primary") => {
    const trigger = get(triggerId);
    await flush(() => {
      trigger.focus();
      trigger.click();
    });
    assert.ok(find("ovpt-tour-popover"), "tour popover should open");
    return trigger;
  };

  return {
    find,
    get,
    openFrom,
    setOpen: (next) => flush(() => setOpenExternal(next)),
    getCompletedCount: () => completedCount,
  };
}

test("OvptGuidedTour restores focus to trigger button when closed via Fermer button", async (t) => {
  const { find, get, openFrom } = await mountHost(t);
  const trigger = await openFrom();
  const closeBtn = get("ovpt-tour-close");

  await flush(() => {
    closeBtn.focus();
    closeBtn.click();
  });

  assert.equal(find("ovpt-tour-popover"), null);
  assert.equal(document.activeElement, trigger);
});

test("OvptGuidedTour restores focus to trigger button when completed via Terminer button", async (t) => {
  const { find, get, openFrom, getCompletedCount } = await mountHost(t);
  const trigger = await openFrom();
  const activeStepCount = steps.filter((s) => matchesStepRole(s, "personal")).length;
  assert.ok(activeStepCount >= 2, "expected at least 2 personal tour steps");

  // Walk through active steps until the final Terminer click closes the tour
  for (let i = 0; i < activeStepCount; i += 1) {
    const nextBtn = get("ovpt-tour-next");
    if (i === activeStepCount - 1) {
      assert.equal(nextBtn.textContent, labels("tour.finish"));
    }
    await flush(() => {
      nextBtn.focus();
      nextBtn.click();
    });
  }

  assert.equal(find("ovpt-tour-popover"), null);
  assert.equal(getCompletedCount(), 1);
  assert.equal(document.activeElement, trigger);
});

test("OvptGuidedTour restores focus to trigger button when dismissed via Escape key", async (t) => {
  const { find, get, openFrom } = await mountHost(t);
  const trigger = await openFrom();
  const nextBtn = get("ovpt-tour-next");

  await flush(() => {
    nextBtn.focus();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });

  assert.equal(find("ovpt-tour-popover"), null);
  assert.equal(document.activeElement, trigger);
});

test("OvptGuidedTour restores focus on external isOpen=false, tracks reopen trigger, and skips detached targets", async (t) => {
  const { find, get, openFrom, setOpen } = await mountHost(t);

  // External close via isOpen prop
  const trigger1 = await openFrom("tour-trigger-primary");
  await flush(() => get("ovpt-tour-next").focus());
  await setOpen(false);
  assert.equal(find("ovpt-tour-popover"), null);
  assert.equal(document.activeElement, trigger1);

  // Reopen from a second trigger button
  const trigger2 = await openFrom("tour-trigger-secondary");
  await flush(() => {
    const closeBtn = get("ovpt-tour-close");
    closeBtn.focus();
    closeBtn.click();
  });
  assert.equal(find("ovpt-tour-popover"), null);
  assert.equal(document.activeElement, trigger2);

  // Detached trigger element must not be focused or throw
  const tempTrigger = document.createElement("button");
  tempTrigger.type = "button";
  document.body.appendChild(tempTrigger);
  await flush(() => {
    tempTrigger.focus();
  });
  await setOpen(true);
  assert.ok(find("ovpt-tour-popover"));
  tempTrigger.remove();
  assert.equal(tempTrigger.isConnected, false);
  await setOpen(false);
  assert.equal(find("ovpt-tour-popover"), null);
  assert.notEqual(document.activeElement, tempTrigger);
});
