import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  ARIA_INVALID_ATTR,
  ARIA_LABEL_ATTR,
  CONFIG,
  DEFAULT_PROGRESS_COLOR,
  DEFAULT_PROGRESS_STYLE,
  HEX_BY_NAME,
  PRESET_COLORS,
  PROGRESS_COLOR_PREF,
  PROGRESS_STYLE_PREF,
} from "../modules/config.mjs";
import { openSingleColorPopover } from "../modules/color-picker.mjs";
import {
  getProgressColor,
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
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.propagationStopped = true;
        },
        ...event,
      };
      for (const fn of list) fn(evt);
      return evt;
    },
    appendChild(child) {
      child.parentElement = el;
      child.parentNode = el;
      children.push(child);
      return child;
    },
    remove() {
      if (!el.parentNode) return;
      const idx = el.parentNode.children.indexOf(el);
      if (idx >= 0) el.parentNode.children.splice(idx, 1);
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
        .split(/(?=[.#])/)
        .every((part) => {
          if (part.startsWith(".")) return el.classList.contains(part.slice(1));
          if (part.startsWith("#")) return el.id === part.slice(1);
          return el.tagName === part.toUpperCase();
        });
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
});

describe("updateConditionalFields progress color row", () => {
  it("toggles .zao-pref-hidden and keeps swatch and input synced", (t) => {
    installStubCSS(t);
    const { prefs, restore } = installMockServices({
      [CONFIG.AI_ENGINE_PREF]: "off",
      [PROGRESS_STYLE_PREF]: "shimmer",
      [PROGRESS_COLOR_PREF]: "#33cc99",
    });
    t.after(restore);

    const swatch = makeFakeElement();
    const input = makeFakeElement();
    const controlWrap = {
      querySelector(selector) {
        if (selector === ".zao-swatch") return swatch;
        if (selector === ".zao-progress-color-input") return input;
        return null;
      },
    };
    const colorRow = {
      classList: makeClassList(),
      querySelector(selector) {
        if (selector === ".zao-progress-color-control") return controlWrap;
        return null;
      },
      querySelectorAll: () => [],
    };
    const dialog = {
      querySelector(selector) {
        if (selector === `#${PROGRESS_COLOR_PREF.replace(/\./g, "-")}`) return colorRow;
        return null;
      },
    };

    updateConditionalFields(dialog);
    assert.equal(colorRow.classList.contains("zao-pref-hidden"), false);
    assert.equal(input.value, "#33cc99");
    assert.equal(swatch.style.background, "#33cc99");

    prefs.setStringPref(PROGRESS_STYLE_PREF, "ring");
    updateConditionalFields(dialog);
    assert.equal(colorRow.classList.contains("zao-pref-hidden"), true);

    prefs.setStringPref(PROGRESS_STYLE_PREF, "solid");
    prefs.setStringPref(PROGRESS_COLOR_PREF, "#f7768e");
    updateConditionalFields(dialog);
    assert.equal(colorRow.classList.contains("zao-pref-hidden"), false);
    assert.equal(input.value, "#f7768e");
    assert.equal(swatch.style.background, "#f7768e");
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
    assert.equal(btn.getAttribute("tooltiptext"), "Auto Organize Tabs (domain rules + AI fallback)");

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
    assert.equal(btn.getAttribute("tooltiptext"), "Auto Organize Tabs (domain rules + AI fallback)");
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
    assert.equal(a.btn.getAttribute(ARIA_LABEL_ATTR), "Auto Organize Tabs (domain rules + AI fallback)");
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

    // Escape stops propagation, prevents default, removes listeners, and restores focus to swatch.
    await assertDocListeners(1);
    const escEvt = doc.dispatch("keydown", { key: "Escape" }, true);
    assert.equal(escEvt.defaultPrevented, true);
    assert.equal(escEvt.propagationStopped, true);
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
  it("commits trimmed valid hex on Enter, reverts invalid on blur, and sets aria-describedby", (t) => {
    installStubCSS(t);
    const doc = installFakeDocument(t);
    const { prefs, restore } = installMockServices({
      [PROGRESS_COLOR_PREF]: "#7aa2f7",
    });
    t.after(restore);

    const row = makeFakeElement("div");
    row.id = PROGRESS_COLOR_PREF.replace(/\./g, "-");
    doc.body.appendChild(row);
    const dialog = {
      querySelector: (selector) => (selector === `#${row.id}` ? row : null),
    };

    installProgressColorControl(dialog);
    const input = row.querySelector(".zao-progress-color-input");
    const swatch = row.querySelector(".zao-swatch");
    assert.ok(input);
    assert.ok(swatch);
    assert.equal(input.maxLength, 20);
    const descId = input.getAttribute("aria-describedby");
    assert.ok(descId);
    assert.ok(row.querySelector(`#${descId}`));

    // Pasted whitespace trims cleanly and commits on Enter.
    input.focus();
    input.value = "  #ff00aa  ";
    input.dispatch("input");
    assert.equal(input.getAttribute(ARIA_INVALID_ATTR), null);
    assert.equal(prefs.getStringPref(PROGRESS_COLOR_PREF, ""), "#ff00aa");
    const enterEvt = input.dispatch("keydown", { key: "Enter" });
    assert.equal(enterEvt.defaultPrevented, true);
    assert.equal(input.value, "#ff00aa");
    assert.equal(swatch.style.background, "#ff00aa");

    // Invalid input sets aria-invalid and reverts to stored hex on blur.
    input.focus();
    input.value = "bad-color";
    input.dispatch("input");
    assert.equal(input.getAttribute(ARIA_INVALID_ATTR), "true");
    input.dispatch("blur");
    assert.equal(input.value, "#ff00aa");
    assert.equal(input.getAttribute(ARIA_INVALID_ATTR), null);
    assert.equal(prefs.getStringPref(PROGRESS_COLOR_PREF, ""), "#ff00aa");
  });
});
