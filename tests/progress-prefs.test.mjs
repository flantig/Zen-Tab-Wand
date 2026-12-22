import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  ARIA_INVALID_ATTR,
  ARIA_LABEL_ATTR,
  CONFIG,
  DEFAULT_PROGRESS_COLOR,
  DEFAULT_PROGRESS_STYLE,
  DIALOG_SELECTOR,
  HEX_BY_NAME,
  PRESET_COLORS,
  PROGRESS_COLOR_PREF,
  PROGRESS_FILL_BY_TABS_PREF,
  PROGRESS_STYLE_PREF,
  PROGRESS_STYLES,
} from "../modules/config.mjs";
import { mountAnchoredPopover, openSingleColorPopover } from "../modules/color-picker.mjs";
import {
  getProgressColor,
  getProgressFillByTabs,
  getProgressStyle,
  isProgressColorVisible,
} from "../modules/rules.mjs";
import { installProgressColorControl, updateConditionalFields } from "../modules/prefs-ui.mjs";
import { addButtonToAllSeparators, setWandProgressState } from "../modules/browser-ui.mjs";
import { domCache } from "../modules/tabs.mjs";
import { installMockServices } from "./helpers/mock-prefs.mjs";
import { installStubCSS, makeAttrs, makeClassList } from "./helpers/mock-dom.mjs";

const makeStyle = () => {
  const props = new Map();
  return {
    background: "",
    left: "",
    top: "",
    setProperty: (name, value) => props.set(name, String(value)),
    getPropertyValue: (name) => props.get(name) || "",
    removeProperty: (name) => props.delete(name),
  };
};

const makeFakeElement = (tag = "div") => {
  const listeners = new Map();
  const children = [];
  const el = {
    tagName: tag.toUpperCase(),
    ...makeAttrs(),
    classList: makeClassList(),
    style: makeStyle(),
    dataset: {},
    parentElement: null,
    parentNode: null,
    children,
    get firstElementChild() {
      return children[0] || null;
    },
    title: "",
    value: "",
    textContent: "",
    id: "",
    focused: false,
    focusCalls: 0,
    type: "",
    placeholder: "",
    maxLength: 0,
    spellcheck: true,
    tabIndex: 0,
    get className() {
      return this._className || "";
    },
    set className(val) {
      this._className = String(val || "");
      for (const cls of this._className.split(/\s+/).filter(Boolean)) {
        el.classList.add(cls);
      }
    },
    addEventListener(type, fn, capture = false) {
      const key = `${type}:${capture ? "1" : "0"}`;
      if (!listeners.has(key)) listeners.set(key, []);
      listeners.get(key).push(fn);
    },
    removeEventListener(type, fn, capture = false) {
      const key = `${type}:${capture ? "1" : "0"}`;
      const list = listeners.get(key);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    listenerCount(type, capture = false) {
      return (listeners.get(`${type}:${capture ? "1" : "0"}`) || []).length;
    },
    dispatch(type, event = {}, capture = false) {
      const key = `${type}:${capture ? "1" : "0"}`;
      const list = [...(listeners.get(key) || [])];
      const evt = {
        target: el,
        defaultPrevented: false,
        propagationStopped: false,
        immediatePropagationStopped: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.propagationStopped = true;
        },
        stopImmediatePropagation() {
          this.immediatePropagationStopped = true;
          this.propagationStopped = true;
        },
        ...event,
      };
      for (const fn of list) {
        fn(evt);
        if (evt.immediatePropagationStopped) break;
      }
      return evt;
    },
    appendChild(child) {
      child.remove?.();
      child.parentElement = el;
      child.parentNode = el;
      children.push(child);
      return child;
    },
    insertBefore(newChild, refChild) {
      newChild.remove?.();
      newChild.parentElement = el;
      newChild.parentNode = el;
      const idx = refChild ? children.indexOf(refChild) : -1;
      if (idx >= 0) children.splice(idx, 0, newChild);
      else children.push(newChild);
      return newChild;
    },
    remove() {
      if (!el.parentNode) return;
      if (Array.isArray(el.parentNode.children)) {
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
      }
      el.parentNode = null;
      el.parentElement = null;
    },
    contains(target) {
      if (target === el) return true;
      return children.some((c) => c.contains?.(target));
    },
    closest() {
      return null;
    },
    focus() {
      el.focused = true;
      el.focusCalls += 1;
      if (globalThis.document) globalThis.document.activeElement = el;
    },
    blur() {
      el.focused = false;
      if (globalThis.document?.activeElement === el) globalThis.document.activeElement = null;
      el.dispatch("blur");
    },
    getBoundingClientRect() {
      return { x: 100, y: 100, left: 100, top: 100, right: 120, bottom: 120, width: 20, height: 20 };
    },
    matches(selector) {
      return selector
        .split(",")
        .map((part) => part.trim())
        .some((part) =>
          part.split(/(?=[.#])/).every((tok) => {
            if (tok.startsWith(".")) return el.classList.contains(tok.slice(1));
            if (tok.startsWith("#")) return el.id === tok.slice(1);
            return el.tagName === tok.toUpperCase();
          }),
        );
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children || []) {
          if (child.matches?.(selector)) out.push(child);
          walk(child);
        }
      };
      walk(el);
      return out;
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] || null;
    },
  };
  return el;
};

const installFakeDocument = (t) => {
  const hadDoc = Object.prototype.hasOwnProperty.call(globalThis, "document");
  const prevDoc = globalThis.document;
  const hadWin = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const prevWin = globalThis.window;

  const docRoot = makeFakeElement("html");
  docRoot.clientWidth = 1280;
  const body = makeFakeElement("body");
  docRoot.appendChild(body);
  const doc = {
    body,
    documentElement: docRoot,
    activeElement: null,
    createElementNS: (_ns, tag) => makeFakeElement(tag),
    querySelectorAll: (selector) => docRoot.querySelectorAll(selector),
    querySelector: (selector) => docRoot.querySelector(selector),
    addEventListener: (...args) => body.addEventListener(...args),
    removeEventListener: (...args) => body.removeEventListener(...args),
    listenerCount: (...args) => body.listenerCount(...args),
    dispatch: (...args) => body.dispatch(...args),
  };
  globalThis.document = doc;
  globalThis.window = { innerWidth: 1280 };

  t.after(() => {
    if (hadDoc) globalThis.document = prevDoc;
    else delete globalThis.document;
    if (hadWin) globalThis.window = prevWin;
    else delete globalThis.window;
  });
  return doc;
};

describe("progress pref getters and visibility", () => {
  it("reads progress style with default and strict own-key fallback", (t) => {
    const { prefs, restore } = installMockServices({});
    t.after(restore);

    assert.equal(getProgressStyle(), DEFAULT_PROGRESS_STYLE);
    assert.equal(DEFAULT_PROGRESS_STYLE, "shimmer");
    assert.equal(CONFIG.PROGRESS_STYLE_PREF, PROGRESS_STYLE_PREF);

    for (const valid of ["shimmer", "solid", "ring"]) {
      prefs.setStringPref(PROGRESS_STYLE_PREF, valid);
      assert.equal(getProgressStyle(), valid);
    }

    for (const bad of ["", "pulse", "toString", "constructor", "__proto__"]) {
      prefs.setStringPref(PROGRESS_STYLE_PREF, bad);
      assert.equal(getProgressStyle(), "shimmer", `expected fallback for ${bad}`);
    }
  });

  it("reads progress color strictly as trimmed hex with default fallback", (t) => {
    const { prefs, restore } = installMockServices({});
    t.after(restore);

    assert.equal(getProgressColor(), DEFAULT_PROGRESS_COLOR);
    assert.equal(DEFAULT_PROGRESS_COLOR, "#7aa2f7");
    assert.equal(CONFIG.PROGRESS_COLOR_PREF, PROGRESS_COLOR_PREF);

    prefs.setStringPref(PROGRESS_COLOR_PREF, "  #ff00aa  ");
    assert.equal(getProgressColor(), "#ff00aa");

    prefs.setStringPref(PROGRESS_COLOR_PREF, "#0f8");
    assert.equal(getProgressColor(), "#0f8");

    for (const bad of ["blue", "#12", "#12345", "not-a-hex", ""]) {
      prefs.setStringPref(PROGRESS_COLOR_PREF, bad);
      assert.equal(getProgressColor(), "#7aa2f7", `expected fallback for ${bad}`);
    }
  });

  it("hides progress color row only in ring mode", () => {
    assert.equal(isProgressColorVisible("shimmer"), true);
    assert.equal(isProgressColorVisible("solid"), true);
    assert.equal(isProgressColorVisible("ring"), false);
    assert.equal(isProgressColorVisible(""), true);
    assert.equal(isProgressColorVisible("unknown"), true);
    assert.equal(isProgressColorVisible(null), true);
  });

  it("reads progress fill-by-tabs boolean with true default on unset or error", (t) => {
    const { prefs, restore } = installMockServices({});
    t.after(restore);

    assert.equal(CONFIG.PROGRESS_FILL_BY_TABS_PREF, PROGRESS_FILL_BY_TABS_PREF);
    assert.equal(getProgressFillByTabs(), true);

    prefs.setBoolPref(PROGRESS_FILL_BY_TABS_PREF, false);
    assert.equal(getProgressFillByTabs(), false);

    prefs.setBoolPref(PROGRESS_FILL_BY_TABS_PREF, true);
    assert.equal(getProgressFillByTabs(), true);

    prefs.getBoolPref = () => {
      throw new Error("pref error");
    };
    assert.equal(getProgressFillByTabs(), true);
  });
});

describe("updateConditionalFields inline progress color swatch", () => {
  it("keeps separate color row hidden, toggles inline swatch, and syncs color", (t) => {
    installStubCSS(t);
    const { prefs, restore } = installMockServices({
      [CONFIG.AI_ENGINE_PREF]: "off",
      [PROGRESS_STYLE_PREF]: "shimmer",
      [PROGRESS_COLOR_PREF]: "#33cc99",
    });
    t.after(restore);

    const swatch = makeFakeElement("button");
    swatch.className = "zao-swatch zao-progress-color-swatch";
    const styleRow = makeFakeElement("div");
    styleRow.id = PROGRESS_STYLE_PREF.replace(/\./g, "-");
    styleRow.appendChild(swatch);

    const colorRow = makeFakeElement("div");
    colorRow.id = PROGRESS_COLOR_PREF.replace(/\./g, "-");

    const fillRow = makeFakeElement("div");
    fillRow.id = PROGRESS_FILL_BY_TABS_PREF.replace(/\./g, "-");
    const fillLabel = makeFakeElement("label");
    const fillCheckbox = makeFakeElement("checkbox");
    fillRow.appendChild(fillLabel);
    fillRow.appendChild(fillCheckbox);

    const dialog = {
      querySelector(selector) {
        if (selector === `#${styleRow.id}`) return styleRow;
        if (selector === `#${colorRow.id}`) return colorRow;
        if (selector === `#${fillRow.id}`) return fillRow;
        return null;
      },
    };

    updateConditionalFields(dialog);
    assert.equal(colorRow.classList.contains("zao-pref-hidden"), true);
    assert.equal(fillRow.classList.contains("zao-control-row"), true);
    assert.equal(fillRow.classList.contains("zao-checkbox-right"), true);
    assert.equal(fillCheckbox.classList.contains("zao-checkbox-control"), true);
    assert.equal(fillRow.firstElementChild, fillCheckbox);
    assert.equal(swatch.classList.contains("zao-pref-hidden"), false);
    assert.equal(swatch.style.background, "#33cc99");
    assert.equal(swatch.title, "Color: #33cc99");

    prefs.setStringPref(PROGRESS_STYLE_PREF, "ring");
    updateConditionalFields(dialog);
    assert.equal(colorRow.classList.contains("zao-pref-hidden"), true);
    assert.equal(swatch.classList.contains("zao-pref-hidden"), true);

    prefs.setStringPref(PROGRESS_STYLE_PREF, "solid");
    prefs.setStringPref(PROGRESS_COLOR_PREF, "#f7768e");
    updateConditionalFields(dialog);
    assert.equal(colorRow.classList.contains("zao-pref-hidden"), true);
    assert.equal(swatch.classList.contains("zao-pref-hidden"), false);
    assert.equal(swatch.style.background, "#f7768e");
    assert.equal(swatch.title, "Color: #f7768e");
  });
});

describe("setWandProgressState", () => {
  const makeWorkspace = (btnPresent = true) => {
    const sep = makeFakeElement();
    const btn = makeFakeElement();
    btn.parentElement = sep;
    btn.closest = (sel) => (sel === ".pinned-tabs-container-separator" ? sep : null);

    const ws = {
      querySelector: (sel) => (btnPresent && sel === `#${CONFIG.BUTTON_ID}` ? btn : null),
    };
    sep.parentElement = ws;
    sep.querySelector = (sel) => (btnPresent && sel === `#${CONFIG.BUTTON_ID}` ? btn : null);
    return { ws, sep, btn };
  };

  it("handles null workspace and missing button safely", (t) => {
    const { restore } = installMockServices({});
    t.after(restore);

    assert.doesNotThrow(() => setWandProgressState(null, { active: true, indeterminate: true }));
    const { ws } = makeWorkspace(false);
    assert.doesNotThrow(() => setWandProgressState(ws, { active: true, ratio: 0.5 }));
    assert.doesNotThrow(() => setWandProgressState(ws, { active: false }));
  });

  it("applies indeterminate, determinate clamping, validation, and clean reset", (t) => {
    const { prefs, restore } = installMockServices({
      [PROGRESS_STYLE_PREF]: "solid",
      [PROGRESS_COLOR_PREF]: "#11aa44",
    });
    t.after(restore);

    const { ws, sep, btn } = makeWorkspace();

    setWandProgressState(ws, {
      active: true,
      indeterminate: true,
      ratio: 0.8,
      tooltip: "Sorting tabs...",
    });
    assert.equal(btn.classList.contains("zao-thinking"), true);
    assert.equal(btn.getAttribute("data-zao-progress-style"), "solid");
    assert.equal(sep.getAttribute("data-zao-progress-style"), "solid");
    assert.equal(btn.getAttribute("data-zao-progress-state"), "indeterminate");
    assert.equal(sep.getAttribute("data-zao-progress-state"), "indeterminate");
    assert.equal(btn.style.getPropertyValue("--zao-progress-pct"), "0%");
    assert.equal(btn.style.getPropertyValue("--zao-progress-ratio"), "0");
    assert.equal(btn.style.getPropertyValue("--zao-progress-color"), "#11aa44");
    assert.equal(sep.style.getPropertyValue("--zao-progress-color"), "#11aa44");
    assert.equal(btn.getAttribute("tooltiptext"), "Sorting tabs...");

    // Determinate clamps out-of-range ratios and falls back on invalid overrides.
    setWandProgressState(ws, {
      active: true,
      style: "invalid-style",
      color: "blue",
      ratio: 1.75,
      tooltip: "   ",
    });
    assert.equal(btn.getAttribute("data-zao-progress-style"), "solid");
    assert.equal(btn.getAttribute("data-zao-progress-state"), "determinate");
    assert.equal(btn.style.getPropertyValue("--zao-progress-pct"), "100%");
    assert.equal(btn.style.getPropertyValue("--zao-progress-ratio"), "1");
    assert.equal(btn.style.getPropertyValue("--zao-progress-color"), "#11aa44");
    assert.equal(btn.getAttribute("tooltiptext"), "Zen Tab Wand: sort tabs");

    setWandProgressState(ws, { active: true, style: "ring", color: "#abc", ratio: -0.4 });
    assert.equal(btn.getAttribute("data-zao-progress-style"), "ring");
    assert.equal(btn.style.getPropertyValue("--zao-progress-pct"), "0%");
    assert.equal(btn.style.getPropertyValue("--zao-progress-ratio"), "0");
    assert.equal(btn.style.getPropertyValue("--zao-progress-color"), "#abc");

    setWandProgressState(ws, { active: true, ratio: Number.NaN });
    assert.equal(btn.style.getPropertyValue("--zao-progress-pct"), "0%");
    assert.equal(btn.style.getPropertyValue("--zao-progress-ratio"), "0");

    prefs.setStringPref(PROGRESS_STYLE_PREF, "shimmer");
    setWandProgressState(ws, null);
    assert.equal(btn.classList.contains("zao-thinking"), false);
    for (const el of [btn, sep]) {
      assert.equal(el.getAttribute("data-zao-progress-style"), null);
      assert.equal(el.getAttribute("data-zao-progress-state"), null);
      assert.equal(el.style.getPropertyValue("--zao-progress-pct"), "");
      assert.equal(el.style.getPropertyValue("--zao-progress-ratio"), "");
      assert.equal(el.style.getPropertyValue("--zao-progress-color"), "");
    }
    assert.equal(btn.getAttribute("tooltiptext"), "Zen Tab Wand: sort tabs");
  });

  it("isolates active progress state per workspace and restores on separator refresh", (t) => {
    const { restore } = installMockServices({});
    t.after(restore);

    const a = makeWorkspace();
    const b = makeWorkspace();

    setWandProgressState(a.ws, {
      active: true,
      style: "shimmer",
      color: "#7aa2f7",
      ratio: 0.6,
      tooltip: "Workspace A",
    });

    assert.equal(a.btn.classList.contains("zao-thinking"), true);
    assert.equal(b.btn.classList.contains("zao-thinking"), false);

    // Simulate separator re-injection across both workspaces.
    const prevGetSeparators = domCache.getSeparators;
    domCache.getSeparators = () => [a.sep, b.sep];
    t.after(() => {
      domCache.getSeparators = prevGetSeparators;
    });

    a.btn.classList.remove("zao-thinking");
    addButtonToAllSeparators();

    assert.equal(a.btn.classList.contains("zao-thinking"), true);
    assert.equal(a.btn.style.getPropertyValue("--zao-progress-pct"), "60%");
    assert.equal(a.btn.getAttribute("tooltiptext"), "Workspace A");
    assert.equal(a.btn.getAttribute(ARIA_LABEL_ATTR), "Workspace A");
    assert.equal(a.btn.getAttribute("aria-busy"), "true");
    assert.equal(b.btn.classList.contains("zao-thinking"), false);
    assert.equal(b.btn.getAttribute("data-zao-progress-style"), null);

    // Clearing workspace A and refreshing clears stale state on button + separator.
    setWandProgressState(a.ws, null);
    a.btn.classList.add("zao-thinking");
    a.btn.setAttribute("data-zao-progress-style", "solid");
    a.sep.setAttribute("data-zao-progress-style", "solid");
    addButtonToAllSeparators();
    assert.equal(a.btn.classList.contains("zao-thinking"), false);
    assert.equal(a.btn.getAttribute("data-zao-progress-style"), null);
    assert.equal(a.sep.getAttribute("data-zao-progress-style"), null);
    assert.equal(a.btn.getAttribute("aria-busy"), null);
    assert.equal(a.btn.getAttribute(ARIA_LABEL_ATTR), "Zen Tab Wand: sort tabs");
  });

  it("supports workspaceEl === document, sep === null, and defaults { active: true } to indeterminate", (t) => {
    const { restore } = installMockServices({});
    t.after(restore);
    const doc = installFakeDocument(t);

    const sep = makeFakeElement("vbox");
    sep.className = "pinned-tabs-container-separator";
    const btn = makeFakeElement("toolbarbutton");
    btn.id = CONFIG.BUTTON_ID;
    btn.closest = (sel) => (sel === ".pinned-tabs-container-separator" ? sep : null);
    sep.appendChild(btn);
    sep.parentElement = null;
    sep.parentNode = doc;
    doc.body.appendChild(sep);

    setWandProgressState(doc, { active: true });
    assert.equal(btn.getAttribute("data-zao-progress-state"), "indeterminate");
    assert.equal(sep.getAttribute("data-zao-progress-state"), "indeterminate");
    assert.equal(btn.getAttribute("aria-busy"), "true");

    // Simulate separator refresh finding active state stored on document via parentNode chain.
    const prevGetSeparators = domCache.getSeparators;
    domCache.getSeparators = () => [sep];
    t.after(() => {
      domCache.getSeparators = prevGetSeparators;
    });
    sep.parentElement = null;
    sep.parentNode = doc;
    btn.classList.remove("zao-thinking");
    addButtonToAllSeparators();
    assert.equal(btn.classList.contains("zao-thinking"), true);
    assert.equal(btn.getAttribute("data-zao-progress-state"), "indeterminate");

    // sep === null still updates btn safely without throwing.
    btn.closest = () => null;
    assert.doesNotThrow(() => setWandProgressState(doc, { active: true, ratio: 0.4 }));
    assert.equal(btn.getAttribute("data-zao-progress-state"), "determinate");
    assert.equal(btn.style.getPropertyValue("--zao-progress-pct"), "40%");
    assert.doesNotThrow(() => setWandProgressState(doc, null));
    assert.equal(btn.getAttribute("aria-busy"), null);
  });

  it("preserves bare .zao-thinking during separator refresh when progress style attr is absent", (t) => {
    const { restore } = installMockServices({});
    t.after(restore);

    const { sep, btn } = makeWorkspace();
    btn.classList.add("zao-thinking");

    const prevGetSeparators = domCache.getSeparators;
    domCache.getSeparators = () => [sep];
    t.after(() => {
      domCache.getSeparators = prevGetSeparators;
    });

    addButtonToAllSeparators();
    assert.equal(btn.classList.contains("zao-thinking"), true);
    assert.equal(btn.getAttribute("data-zao-progress-style"), null);
  });

  it("normalizes workspaceEl via closest('zen-workspace') so parent and child share state", (t) => {
    const { restore } = installMockServices({});
    t.after(restore);

    const zenWs = makeFakeElement("zen-workspace");
    const section = makeFakeElement("vbox");
    const sep = makeFakeElement("vbox");
    const btn = makeFakeElement("toolbarbutton");
    btn.id = CONFIG.BUTTON_ID;
    btn.closest = (sel) => (sel === ".pinned-tabs-container-separator" ? sep : null);
    section.closest = (sel) => (sel === "zen-workspace" ? zenWs : null);
    zenWs.closest = (sel) => (sel === "zen-workspace" ? zenWs : null);

    sep.appendChild(btn);
    section.appendChild(sep);
    zenWs.appendChild(section);

    setWandProgressState(section, { active: true, style: "solid", ratio: 0.5, tooltip: "Shared" });
    assert.equal(btn.getAttribute("data-zao-progress-style"), "solid");
    assert.equal(btn.style.getPropertyValue("--zao-progress-pct"), "50%");

    // Clearing via the parent <zen-workspace> clears the state written via inner section.
    setWandProgressState(zenWs, null);
    assert.equal(btn.classList.contains("zao-thinking"), false);
    assert.equal(btn.getAttribute("data-zao-progress-style"), null);

    const prevGetSeparators = domCache.getSeparators;
    domCache.getSeparators = () => [sep];
    t.after(() => {
      domCache.getSeparators = prevGetSeparators;
    });
    btn.classList.add("zao-thinking");
    btn.setAttribute("data-zao-progress-style", "solid");
    addButtonToAllSeparators();
    assert.equal(btn.classList.contains("zao-thinking"), false);
    assert.equal(btn.getAttribute("data-zao-progress-style"), null);
  });

  it("clears separator progress state even when #tab-wand-button is missing", (t) => {
    const { restore } = installMockServices({});
    t.after(restore);

    const ws = makeFakeElement("zen-workspace");
    const sep = makeFakeElement("vbox");
    sep.className = "pinned-tabs-container-separator";
    sep.setAttribute("data-zao-progress-style", "shimmer");
    sep.setAttribute("data-zao-progress-state", "determinate");
    sep.style.setProperty("--zao-progress-pct", "60%");
    sep.style.setProperty("--zao-progress-ratio", "0.6");
    sep.style.setProperty("--zao-progress-color", "#7aa2f7");
    ws.appendChild(sep);

    setWandProgressState(ws, null);
    assert.equal(sep.getAttribute("data-zao-progress-style"), null);
    assert.equal(sep.getAttribute("data-zao-progress-state"), null);
    assert.equal(sep.style.getPropertyValue("--zao-progress-pct"), "");
    assert.equal(sep.style.getPropertyValue("--zao-progress-ratio"), "");
    assert.equal(sep.style.getPropertyValue("--zao-progress-color"), "");
  });

  it("does not apply progress to an unrelated separator when #tab-wand-button lives outside a separator", (t) => {
    const { restore } = installMockServices({});
    t.after(restore);

    const ws = makeFakeElement("zen-workspace");
    const unrelatedSep = makeFakeElement("vbox");
    unrelatedSep.className = "pinned-tabs-container-separator";
    const peripheryBtn = makeFakeElement("toolbarbutton");
    peripheryBtn.id = CONFIG.BUTTON_ID;
    peripheryBtn.closest = () => null;
    ws.appendChild(unrelatedSep);
    ws.appendChild(peripheryBtn);

    setWandProgressState(ws, { active: true, style: "solid", ratio: 0.5 });
    assert.equal(peripheryBtn.getAttribute("data-zao-progress-style"), "solid");
    assert.equal(unrelatedSep.getAttribute("data-zao-progress-style"), null);

    unrelatedSep.setAttribute("data-zao-progress-style", "shimmer");
    setWandProgressState(ws, null);
    assert.equal(peripheryBtn.getAttribute("data-zao-progress-style"), null);
    assert.equal(unrelatedSep.getAttribute("data-zao-progress-style"), "shimmer");
  });
});

describe("mountAnchoredPopover", () => {
  it("positions, clamps, dismisses on Escape and outside mousedown, and cleans up replaced listeners", async (t) => {
    const doc = installFakeDocument(t);
    const dialog = makeFakeElement("dialog");
    dialog.className = "sineItemPreferenceDialog";
    doc.body.appendChild(dialog);

    const anchor = makeFakeElement("button");
    anchor.closest = (sel) => (sel === DIALOG_SELECTOR ? dialog : null);
    anchor.getBoundingClientRect = () => ({
      x: 1250,
      y: 20,
      left: 1250,
      top: 20,
      right: 1270,
      bottom: 40,
      width: 20,
      height: 20,
    });
    dialog.appendChild(anchor);

    const pop1 = makeFakeElement("div");
    pop1.className = "zao-test-popover";
    pop1.getBoundingClientRect = () => ({ width: 200, height: 100 });
    const search1 = makeFakeElement("input");
    let selectCalls = 0;
    search1.select = () => {
      selectCalls += 1;
    };
    pop1.appendChild(search1);

    let dismiss1 = 0;
    mountAnchoredPopover(pop1, anchor, {
      replaceSelector: ".zao-test-popover",
      focusEl: search1,
      selectFocus: true,
      focusAsync: true,
      onDismiss: () => {
        dismiss1 += 1;
      },
    });

    // Mounted inside dialog, clamped horizontally, and flipped below because top=20 cannot fit above.
    assert.equal(pop1.parentElement, dialog);
    assert.equal(pop1.style.left, `${1280 - 200 - CONFIG.POPOVER_GAP_PX}px`);
    assert.equal(pop1.style.top, `${40 + CONFIG.POPOVER_GAP_PX}px`);
    assert.equal(search1.focusCalls, 0);

    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(search1.focusCalls, 1);
    assert.equal(selectCalls, 1);
    assert.equal(doc.listenerCount("mousedown", true), 1);
    assert.equal(doc.listenerCount("keydown", true), 1);

    // Replacing with a second popover cleans up the first without leaking listeners.
    const pop2 = makeFakeElement("div");
    pop2.className = "zao-test-popover";
    pop2.getBoundingClientRect = () => ({ width: 100, height: 50 });
    let dismiss2 = 0;
    mountAnchoredPopover(pop2, anchor, {
      replaceSelector: ".zao-test-popover",
      onDismiss: () => {
        dismiss2 += 1;
      },
    });
    assert.equal(dismiss1, 1);
    assert.equal(pop1.parentElement, null);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(doc.listenerCount("mousedown", true), 1);
    assert.equal(doc.listenerCount("keydown", true), 1);

    // Escape stops immediate propagation, prevents default, calls onDismiss, and restores focus to anchor.
    const escEvt = doc.dispatch("keydown", { key: "Escape" }, true);
    assert.equal(escEvt.defaultPrevented, true);
    assert.equal(escEvt.immediatePropagationStopped, true);
    assert.equal(dismiss2, 1);
    assert.equal(anchor.focusCalls, 1);
    assert.equal(doc.listenerCount("mousedown", true), 0);
    assert.equal(doc.listenerCount("keydown", true), 0);

    // Clicking a child inside anchor does not dismiss; outside mousedown does and cleans up listeners.
    const anchorIcon = makeFakeElement("svg");
    anchor.appendChild(anchorIcon);
    const pop3 = makeFakeElement("div");
    pop3.className = "zao-test-popover";
    pop3.getBoundingClientRect = () => ({ width: 100, height: 50 });
    let dismiss3 = 0;
    mountAnchoredPopover(pop3, anchor, {
      replaceSelector: ".zao-test-popover",
      onDismiss: () => {
        dismiss3 += 1;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    doc.dispatch("mousedown", { target: anchorIcon }, true);
    assert.equal(dismiss3, 0);
    assert.equal(pop3.parentElement, dialog);
    doc.dispatch("mousedown", { target: doc.body }, true);
    assert.equal(dismiss3, 1);
    assert.equal(pop3.parentElement, null);
    assert.equal(doc.listenerCount("mousedown", true), 0);
    assert.equal(doc.listenerCount("keydown", true), 0);

    // A throwing onDismiss still detaches DOM and listeners cleanly.
    const pop4 = makeFakeElement("div");
    pop4.className = "zao-test-popover";
    pop4.getBoundingClientRect = () => ({ width: 100, height: 50 });
    mountAnchoredPopover(pop4, anchor, {
      replaceSelector: ".zao-test-popover",
      onDismiss: () => {
        throw new Error("boom");
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.throws(() => doc.dispatch("mousedown", { target: doc.body }, true), /boom/);
    assert.equal(pop4.parentElement, null);
    assert.equal(doc.listenerCount("mousedown", true), 0);
    assert.equal(doc.listenerCount("keydown", true), 0);
  });
});

describe("mountAnchoredPopover vertical placement", () => {
  it("opens below the anchor and flips above only when the viewport bottom would clip it", (t) => {
    const doc = installFakeDocument(t);
    doc.documentElement.clientHeight = 800;
    const dialog = makeFakeElement("dialog");
    dialog.className = "sineItemPreferenceDialog";
    doc.body.appendChild(dialog);
    const placeAt = (top) => {
      const anchor = makeFakeElement("button");
      anchor.closest = (sel) => (sel === DIALOG_SELECTOR ? dialog : null);
      anchor.getBoundingClientRect = () => ({ left: 100, top, right: 120, bottom: top + 20, width: 20, height: 20 });
      dialog.appendChild(anchor);
      const pop = makeFakeElement("div");
      pop.getBoundingClientRect = () => ({ width: 200, height: 100 });
      const { close } = mountAnchoredPopover(pop, anchor);
      close();
      return pop.style.top;
    };

    assert.equal(placeAt(200), `${220 + CONFIG.POPOVER_GAP_PX}px`);
    assert.equal(placeAt(760), `${760 - 100 - CONFIG.POPOVER_GAP_PX}px`);
  });
});

describe("openSingleColorPopover", () => {
  it("handles invalid hex, preset.hex after HEX_BY_NAME mutation, Escape focus restore, and listener cleanup", async (t) => {
    const doc = installFakeDocument(t);
    const bluePreset = PRESET_COLORS.find((p) => p.name === "blue");
    const origBlue = HEX_BY_NAME.get("blue");
    t.after(() => HEX_BY_NAME.set("blue", origBlue));
    HEX_BY_NAME.set("blue", "rgb(119, 161, 230)");

    const swatch1 = makeFakeElement("button");
    doc.body.appendChild(swatch1);
    const changes = [];
    openSingleColorPopover(bluePreset.hex, swatch1, (hex) => changes.push(hex));

    const pop1 = doc.querySelector(".zao-color-popover");
    const input1 = pop1.querySelector("input");
    assert.ok(input1.getAttribute("aria-describedby"));
    assert.equal(input1.getAttribute(ARIA_LABEL_ATTR), "Hex color value");
    assert.equal(input1.placeholder, DEFAULT_PROGRESS_COLOR);
    assert.equal(input1.maxLength, 20);
    assert.equal(input1.focused, true);

    const blueDot = pop1.querySelectorAll(".zao-preset").find((d) => d.title === "blue");
    assert.equal(blueDot.getAttribute(ARIA_LABEL_ATTR), `blue (${bluePreset.hex})`);
    assert.equal(blueDot.getAttribute("aria-pressed"), "true");

    // Typing invalid hex marks aria-invalid and clears active preset dot.
    input1.value = "not-hex";
    input1.dispatch("input");
    assert.equal(input1.getAttribute(ARIA_INVALID_ATTR), "true");
    assert.equal(blueDot.getAttribute("aria-pressed"), "false");
    assert.equal(blueDot.classList.contains("zao-preset-active"), false);

    // Preset click still emits preset.hex even though HEX_BY_NAME holds rgb(...).
    blueDot.dispatch("click");
    assert.deepEqual(changes, [bluePreset.hex]);
    assert.equal(input1.getAttribute(ARIA_INVALID_ATTR), null);
    assert.equal(blueDot.getAttribute("aria-pressed"), "true");

    const assertDocListeners = async (expected) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(doc.listenerCount("keydown", true), expected);
      assert.equal(doc.listenerCount("mousedown", true), expected);
    };

    // Escape stops immediate propagation, prevents default, removes listeners, and restores focus to swatch.
    await assertDocListeners(1);
    const escEvt = doc.dispatch("keydown", { key: "Escape" }, true);
    assert.equal(escEvt.defaultPrevented, true);
    assert.equal(escEvt.immediatePropagationStopped, true);
    assert.equal(swatch1.focusCalls, 1);
    assert.equal(doc.listenerCount("keydown", true), 0);
    assert.equal(doc.listenerCount("mousedown", true), 0);

    // Opening a second popover cleans up the first popover's document listeners.
    openSingleColorPopover("#ff00aa", swatch1, () => {});
    await assertDocListeners(1);

    const swatch2 = makeFakeElement("button");
    doc.body.appendChild(swatch2);
    openSingleColorPopover("#00ffaa", swatch2, () => {});
    await assertDocListeners(1);
    doc.dispatch("keydown", { key: "Escape" }, true);
    assert.equal(doc.listenerCount("keydown", true), 0);
    assert.equal(doc.listenerCount("mousedown", true), 0);
  });
});

describe("installProgressColorControl", () => {
  it("mounts swatch inline beside dropdown, hides separate row, stays idempotent, and saves picked colors", (t) => {
    installStubCSS(t);
    const doc = installFakeDocument(t);
    const { prefs, restore } = installMockServices({
      [PROGRESS_STYLE_PREF]: "ring",
      [PROGRESS_COLOR_PREF]: "#7aa2f7",
    });
    t.after(restore);

    const styleRow = makeFakeElement("div");
    styleRow.id = PROGRESS_STYLE_PREF.replace(/\./g, "-");
    const label = makeFakeElement("label");
    label.className = "sineItemPreferenceLabel";
    const dropdown = makeFakeElement("div");
    dropdown.className = "zao-custom-dropdown zao-open";
    const dropdownBtn = makeFakeElement("button");
    dropdownBtn.className = "zao-custom-dropdown-button";
    dropdownBtn.setAttribute("aria-expanded", "true");
    dropdown.appendChild(dropdownBtn);
    styleRow.appendChild(label);
    styleRow.appendChild(dropdown);

    const colorRow = makeFakeElement("div");
    colorRow.id = PROGRESS_COLOR_PREF.replace(/\./g, "-");

    doc.body.appendChild(styleRow);
    doc.body.appendChild(colorRow);

    const dialog = {
      querySelector(selector) {
        if (selector === `#${styleRow.id}`) return styleRow;
        if (selector === `#${colorRow.id}`) return colorRow;
        return null;
      },
      querySelectorAll(selector) {
        if (selector === ".zao-custom-dropdown.zao-open") {
          return dropdown.classList.contains("zao-open") ? [dropdown] : [];
        }
        return [];
      },
    };

    installProgressColorControl(dialog);
    assert.equal(colorRow.classList.contains("zao-pref-hidden"), true);

    const controlWraps = styleRow.querySelectorAll(".zao-progress-style-control");
    assert.equal(controlWraps.length, 1);
    const controlWrap = controlWraps[0];
    assert.equal(styleRow.children[0], label);
    assert.equal(styleRow.children[1], controlWrap);
    assert.equal(controlWrap.children[0], dropdown);

    const swatch = controlWrap.children[1];
    assert.equal(swatch.classList.contains("zao-swatch"), true);
    assert.equal(swatch.classList.contains("zao-progress-color-swatch"), true);
    assert.equal(swatch.classList.contains("zao-pref-hidden"), true);
    assert.equal(swatch.type, "button");
    assert.equal(swatch.getAttribute(ARIA_LABEL_ATTR), "Progress indicator color");
    assert.equal(swatch.style.background, "#7aa2f7");
    assert.equal(swatch.title, "Color: #7aa2f7");

    // Re-running after switching style must not duplicate controls or listeners.
    prefs.setStringPref(PROGRESS_STYLE_PREF, "solid");
    prefs.setStringPref(PROGRESS_COLOR_PREF, "#11aa44");
    installProgressColorControl(dialog);
    assert.equal(styleRow.querySelectorAll(".zao-progress-style-control").length, 1);
    assert.equal(styleRow.querySelectorAll(".zao-custom-dropdown").length, 1);
    assert.equal(styleRow.querySelectorAll(".zao-progress-color-swatch").length, 1);
    assert.equal(swatch.listenerCount("click"), 1);
    assert.equal(swatch.classList.contains("zao-pref-hidden"), false);
    assert.equal(swatch.style.background, "#11aa44");
    assert.equal(swatch.title, "Color: #11aa44");

    // Clicking the swatch closes open dropdowns, opens the popover, and saves preset selection.
    swatch.dispatch("click");
    assert.equal(dropdown.classList.contains("zao-open"), false);
    assert.equal(dropdownBtn.getAttribute("aria-expanded"), "false");

    const pop = doc.querySelector(".zao-color-popover");
    assert.ok(pop);
    const bluePreset = PRESET_COLORS.find((p) => p.name === "blue");
    const blueDot = pop.querySelectorAll(".zao-preset").find((d) => d.title === "blue");
    blueDot.dispatch("click");

    assert.equal(prefs.getStringPref(PROGRESS_COLOR_PREF, ""), bluePreset.hex);
    assert.equal(swatch.style.background, bluePreset.hex);
    assert.equal(swatch.title, `Color: ${bluePreset.hex}`);

    // Typing a valid hex and pressing Enter persists, updates the swatch, and closes popover.
    const hexInput = pop.querySelector("input");
    hexInput.value = "  #ff00aa  ";
    hexInput.dispatch("keydown", { key: "Enter" });
    assert.equal(prefs.getStringPref(PROGRESS_COLOR_PREF, ""), "#ff00aa");
    assert.equal(swatch.style.background, "#ff00aa");
    assert.equal(swatch.title, "Color: #ff00aa");
    assert.equal(doc.querySelector(".zao-color-popover"), null);
  });
});

describe("ring theme foreground CSS contract", () => {
  it("uses currentColor for ring tokens and avoids dark prefers-color-scheme overrides", () => {
    const css = readFileSync(new URL("../userChrome.css", import.meta.url), "utf8");
    assert.match(css, /--zao-ring-color:\s*currentColor;/);
    assert.match(css, /--zao-ring-track-color:\s*color-mix\(in srgb,\s*currentColor 25%,\s*transparent\);/);
    assert.match(
      css,
      /:root:not\(\[zen-sidebar-expanded="true"\]\)\s+\.pinned-tabs-container-separator\[data-zao-progress-style="ring"\]\s+toolbarseparator::after\s*\{[^}]*--zao-ring-color:\s*var\(--toolbar-color,\s*var\(--toolbox-textcolor,\s*currentColor\)\);/s,
    );
    assert.doesNotMatch(
      css,
      /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{[^}]*--zao-ring-/s,
    );
  });

  it("keeps PROGRESS_STYLES labels and fill-by-tabs pref in sync with preferences.json", () => {
    assert.equal(PROGRESS_STYLES.ring, "Ring");
    const prefs = JSON.parse(readFileSync(new URL("../preferences.json", import.meta.url), "utf8"));
    const stylePref = prefs.find((entry) => entry.property === PROGRESS_STYLE_PREF);
    assert.ok(stylePref, "progress-style entry missing from preferences.json");
    assert.deepEqual(
      stylePref.options,
      Object.entries(PROGRESS_STYLES).map(([value, label]) => ({ label, value })),
    );

    const colorIdx = prefs.findIndex((entry) => entry.property === PROGRESS_COLOR_PREF);
    const fillIdx = prefs.findIndex((entry) => entry.property === PROGRESS_FILL_BY_TABS_PREF);
    assert.equal(fillIdx, colorIdx + 1, "progress-fill-by-tabs must follow progress-color");
    assert.deepEqual(prefs[fillIdx], {
      type: "checkbox",
      label: "Progress follows tabs sorted",
      property: PROGRESS_FILL_BY_TABS_PREF,
      defaultValue: true,
    });
  });

  it("gives preview modal title chips trailing inline padding", () => {
    const css = readFileSync(new URL("../userChrome.css", import.meta.url), "utf8");
    assert.match(css, /\.zao-preview-title-chip\s*\{[^}]*padding-inline:\s*4px 10px;/s);
  });
});

describe("preferences.json dropdown options", () => {
  // Sine pastes option labels and values into XML unescaped; "&" or "<" drops every later row.
  it("contain no XML markup characters", () => {
    const prefs = JSON.parse(readFileSync(new URL("../preferences.json", import.meta.url), "utf8"));
    for (const { label, value } of prefs.flatMap((pref) => pref.options ?? [])) {
      assert.doesNotMatch(`${label}${value}`, /[&<>"]/, label);
    }
  });
});
