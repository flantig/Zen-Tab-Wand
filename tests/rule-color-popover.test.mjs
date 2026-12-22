import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  CONFIG,
  HTML_NS,
  ZEN_COLOR_NAMES,
  bgForName,
  buildGradientCss,
} from "../modules/config.mjs";
import { SVG_NS } from "../modules/svg-icons.mjs";
import {
  clearRuleColor,
  openRuleColorPopover,
  pickComplementaryPreset,
  removeRuleStop,
} from "../modules/rule-color-popover.mjs";
import {
  buildBackupRestoreSection,
  buildRulesEditor,
  teardownRulesPrefObserver,
} from "../modules/widget.mjs";
import {
  setupSettingsObserver,
  teardownSettingsObserver,
} from "../modules/prefs-ui.mjs";
import { installMockServices } from "./helpers/mock-prefs.mjs";
import { installStubCSS, makeAttrs, makeClassList } from "./helpers/mock-dom.mjs";

const matchesCompound = (el, sel) => {
  if (!el || el.nodeType !== 1) return false;
  const parts = sel.match(/([.#]?[\w-]+|\[[^\]]+\])/g) || [];
  if (parts.length === 0) return false;
  return parts.every((part) => {
    if (part.startsWith(".")) return el.classList.contains(part.slice(1));
    if (part.startsWith("#")) return el.id === part.slice(1);
    if (part.startsWith("[")) {
      const m = part.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
      if (!m) return false;
      return m[2] === undefined ? el.hasAttribute(m[1]) : el.getAttribute(m[1]) === m[2];
    }
    return el.tagName === part.toLowerCase();
  });
};

const matchesSelector = (el, selector) =>
  selector
    .split(",")
    .map((s) => s.trim())
    .some((s) => matchesCompound(el, s));

const findDescendants = (root, selector, out = []) => {
  for (const child of root.children || []) {
    if (matchesSelector(child, selector)) out.push(child);
    findDescendants(child, selector, out);
  }
  return out;
};

const makeEventTarget = (defaultTarget) => {
  const listeners = [];
  return {
    addEventListener(type, fn, capture = false) {
      listeners.push({ type, fn, capture: Boolean(capture) });
    },
    removeEventListener(type, fn, capture = false) {
      const cap = Boolean(capture);
      const idx = listeners.findIndex(
        (entry) => entry.type === type && entry.fn === fn && entry.capture === cap,
      );
      if (idx !== -1) listeners.splice(idx, 1);
    },
    dispatchEvent(raw) {
      const event = {
        type: raw.type,
        target: raw.target ?? defaultTarget(),
        key: raw.key,
        bubbles: raw.bubbles ?? false,
        defaultPrevented: false,
        stopped: false,
        preventDefault() {
          event.defaultPrevented = true;
        },
        stopPropagation() {
          event.stopped = true;
        },
        stopImmediatePropagation() {
          event.stopped = true;
        },
      };
      for (const entry of [...listeners]) {
        if (entry.type === event.type) entry.fn(event);
        if (event.stopped) break;
      }
      return event;
    },
  };
};

const makeNode = (tag) => {
  const attrs = makeAttrs();
  const classList = makeClassList();
  const children = [];
  let textVal = "";

  const node = {
    nodeType: 1,
    tagName: String(tag).toLowerCase(),
    localName: String(tag).toLowerCase(),
    children,
    parentNode: null,
    dataset: {},
    style: { background: "", left: "", top: "", display: "", cssText: "" },
    title: "",
    value: "",
    type: "",
    id: "",
    tabIndex: 0,
    isConnected: true,
    checked: false,
    _selected: false,
    get parentElement() {
      return node.parentNode;
    },
    get nextSibling() {
      if (!node.parentNode) return null;
      const i = node.parentNode.children.indexOf(node);
      return i >= 0 ? node.parentNode.children[i + 1] || null : null;
    },
    get nextElementSibling() {
      return node.nextSibling;
    },
    get firstChild() {
      return children[0] || null;
    },
    get textContent() {
      if (children.length === 0) return textVal;
      return children.map((c) => c.textContent || "").join("");
    },
    set textContent(v) {
      children.length = 0;
      textVal = String(v ?? "");
    },
    get className() {
      return attrs.getAttribute("class") || "";
    },
    set className(val) {
      const prev = (attrs.getAttribute("class") || "").split(/\s+/).filter(Boolean);
      const next = String(val || "").split(/\s+/).filter(Boolean);
      prev.forEach((c) => classList.remove(c));
      next.forEach((c) => classList.add(c));
      attrs.setAttribute("class", next.join(" "));
    },
    setAttribute(name, val) {
      const s = String(val);
      attrs.setAttribute(name, s);
      if (name === "class") {
        node.className = s;
      } else if (name === "id") {
        node.id = s;
      }
    },
    getAttribute: attrs.getAttribute,
    removeAttribute: attrs.removeAttribute,
    hasAttribute: attrs.hasAttribute,
    appendChild(child) {
      if (!child) return child;
      child.remove?.();
      child.parentNode = node;
      children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      if (!child) return child;
      child.remove?.();
      child.parentNode = node;
      const idx = ref ? children.indexOf(ref) : -1;
      if (idx === -1) children.push(child);
      else children.splice(idx, 0, child);
      return child;
    },
    replaceWith(replacement) {
      if (!node.parentNode) return;
      const idx = node.parentNode.children.indexOf(node);
      if (idx === -1) return;
      replacement.remove?.();
      replacement.parentNode = node.parentNode;
      node.parentNode.children[idx] = replacement;
      node.parentNode = null;
    },
    replaceChildren(...nextChildren) {
      for (const c of children) c.parentNode = null;
      children.length = 0;
      for (const c of nextChildren) node.appendChild(c);
    },
    remove() {
      if (!node.parentNode) return;
      const idx = node.parentNode.children.indexOf(node);
      if (idx !== -1) node.parentNode.children.splice(idx, 1);
      node.parentNode = null;
    },
    contains(target) {
      return target === node || children.some((c) => c.contains?.(target));
    },
    matches(sel) {
      return matchesSelector(node, sel);
    },
    closest(sel) {
      let cur = node;
      while (cur) {
        if (matchesSelector(cur, sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    querySelector(sel) {
      return findDescendants(node, sel)[0] || null;
    },
    querySelectorAll(sel) {
      return findDescendants(node, sel);
    },
    ...makeEventTarget(() => node),
    click() {
      node.dispatchEvent({ type: "click" });
    },
    focus() {},
    select() {
      node._selected = true;
    },
    getBoundingClientRect() {
      return { left: 40, top: 100, right: 80, bottom: 124, width: 40, height: 24 };
    },
    classList,
  };
  return node;
};

const installTestDom = (t, { confirmImpl } = {}) => {
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    MutationObserver: globalThis.MutationObserver,
    alert: globalThis.alert,
  };
  const docEl = makeNode("html");
  const body = makeNode("body");
  docEl.appendChild(body);

  const doc = {
    documentElement: docEl,
    body,
    head: makeNode("head"),
    createElement(tag) {
      return makeNode(tag);
    },
    createElementNS(ns, tag) {
      assert.ok([HTML_NS, SVG_NS].includes(ns), `unexpected namespace ${ns}`);
      return makeNode(tag);
    },
    getElementById(id) {
      return findDescendants(docEl, `#${id}`)[0] || null;
    },
    querySelector(sel) {
      return findDescendants(docEl, sel)[0] || null;
    },
    querySelectorAll(sel) {
      return findDescendants(docEl, sel);
    },
    ...makeEventTarget(() => body),
  };

  class StubMutationObserver {
    observe() {}
    disconnect() {}
  }

  globalThis.document = doc;
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    confirm: confirmImpl || (() => true),
  };
  globalThis.MutationObserver = StubMutationObserver;
  globalThis.alert = (msg) => {
    throw new Error(`Unexpected alert: ${msg}`);
  };

  t.after(() => {
    teardownRulesPrefObserver();
    teardownSettingsObserver();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  });

  return { doc, docEl, body };
};

const assertNoNestedButtons = (root) => {
  for (const btn of root.querySelectorAll("button")) {
    const nested = btn.querySelectorAll("button");
    assert.equal(nested.length, 0, `Nested <button> found inside .${btn.className}`);
  }
};

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const pressKey = (target, key) => target.dispatchEvent({ type: "keydown", key });

describe("rule-color-popover pure helpers", () => {
  it("pickComplementaryPreset returns unused Zen preset names without slate or hexes", () => {
    const first = pickComplementaryPreset([]);
    assert.equal(ZEN_COLOR_NAMES.has(first), true);
    assert.notEqual(first, "slate");
    assert.equal(first.startsWith("#"), false);

    const second = pickComplementaryPreset([` ${first.toUpperCase()} `]);
    assert.equal(ZEN_COLOR_NAMES.has(second), true);
    assert.notEqual(second, first);

    const third = pickComplementaryPreset(["purple", "cyan", "orange"]);
    assert.equal(third, "green");

    const allNames = [...ZEN_COLOR_NAMES];
    const fallback = pickComplementaryPreset(allNames);
    assert.equal(ZEN_COLOR_NAMES.has(fallback), true);
    assert.notEqual(fallback, "slate");
  });

  it("removeRuleStop shifts color3 into color2 on idx 1, deletes color3 on idx 2, and no-ops idx 0", () => {
    const rShift = { name: "Work", color: "blue", color2: "purple", color3: "cyan" };
    assert.equal(removeRuleStop(rShift, 1), true);
    assert.deepEqual(rShift, { name: "Work", color: "blue", color2: "cyan" });

    assert.equal(removeRuleStop(rShift, 1), true);
    assert.deepEqual(rShift, { name: "Work", color: "blue" });

    const rThird = { name: "Media", color: "blue", color2: "purple", color3: "orange" };
    assert.equal(removeRuleStop(rThird, 2), true);
    assert.deepEqual(rThird, { name: "Media", color: "blue", color2: "purple" });

    const rZero = { name: "Docs", color: "blue", color2: "purple", color3: "green" };
    assert.equal(removeRuleStop(rZero, 0), false);
    assert.deepEqual(rZero, { name: "Docs", color: "blue", color2: "purple", color3: "green" });

    assert.equal(removeRuleStop(null, 1), false);
  });

  it("clearRuleColor preserves secondary stops in none mode and clears all stops in gradient modes", () => {
    const inNone = { name: "Work", color: "blue", color2: "purple", color3: "cyan" };
    clearRuleColor(inNone, "none");
    assert.deepEqual(inNone, { name: "Work", color2: "purple", color3: "cyan" });

    const inGrad = { name: "Work", color: "blue", color2: "purple", color3: "cyan" };
    clearRuleColor(inGrad, "left-right");
    assert.deepEqual(inGrad, { name: "Work" });

    clearRuleColor(null, "none");
  });
});

describe("openRuleColorPopover DOM & interactions", () => {
  it("renders sibling stop buttons with zero nested buttons and manages up to 3 stops in gradient mode", (t) => {
    installTestDom(t);
    const rule = { name: "Dev", color: "blue", domains: ["github.com"] };
    const swatch = makeNode("div");
    let changes = 0;

    const shell = openRuleColorPopover(rule, swatch, {
      gradientStyle: "left-right",
      minimalStyle: false,
      onChange: () => {
        changes += 1;
      },
    });
    try {
      assert.equal(shell.pop.querySelector(".pop-title").querySelector("span").textContent, "Dev color");
      assert.equal(shell.pop.querySelector(".zao-pop-close") !== null, true);
      assert.equal(shell.pop.querySelector(".grad-preview-bar") !== null, true);
      assert.equal(shell.pop.querySelector(".grad-stops-row") !== null, true);
      assertNoNestedButtons(shell.pop);

      // Stop 0 has no remove button; action button says "Clear color".
      const initialSlots = shell.pop.querySelectorAll(".grad-stop-slot");
      assert.equal(initialSlots.length, 1);
      assert.equal(initialSlots[0].querySelector(".grad-stop-remove"), null);
      assert.equal(shell.pop.querySelector(".grad-action-btn").textContent, "Clear color");

      // Add stop 2 and stop 3; add button hides at 3 stops.
      shell.pop.querySelector(".grad-add-stop").click();
      assert.equal(ZEN_COLOR_NAMES.has(rule.color2), true);
      assert.notEqual(rule.color2, "blue");
      assert.equal(shell.pop.querySelectorAll(".grad-stop-slot").length, 2);
      assert.equal(shell.pop.querySelector(".zao-color-hex").value, rule.color2);
      assert.equal(shell.pop.querySelector(".grad-action-btn").textContent, "Remove stop");

      shell.pop.querySelector(".grad-add-stop").click();
      assert.equal(ZEN_COLOR_NAMES.has(rule.color3), true);
      assert.equal(shell.pop.querySelectorAll(".grad-stop-slot").length, 3);
      assert.equal(shell.pop.querySelector(".grad-add-stop"), null);
      assert.equal(shell.pop.querySelector(".zao-color-hex").value, rule.color3);
      assert.equal(shell.pop.querySelector(".grad-action-btn").textContent, "Remove stop");
      assertNoNestedButtons(shell.pop);

      // Confirm sibling layout: swatch + remove are direct children of .grad-stop-slot.
      const slot1 = shell.pop.querySelectorAll(".grad-stop-slot")[1];
      assert.equal(slot1.children[0].classList.contains("grad-stop-swatch"), true);
      assert.equal(slot1.children[1].classList.contains("grad-stop-remove"), true);

      // Switch back to stop 0: hex input and action label update.
      shell.pop.querySelectorAll(".grad-stop-swatch")[0].click();
      assert.equal(shell.pop.querySelector(".zao-color-hex").value, "blue");
      assert.equal(shell.pop.querySelector(".grad-action-btn").textContent, "Clear color");

      // Remove stop 1 via sibling remove button: color3 shifts into color2 and '+' reappears.
      const origStop3 = rule.color3;
      shell.pop.querySelectorAll(".grad-stop-slot")[1].querySelector(".grad-stop-remove").click();
      assert.equal(rule.color2, origStop3);
      assert.equal(rule.color3, undefined);
      assert.equal(shell.pop.querySelectorAll(".grad-stop-slot").length, 2);
      assert.equal(shell.pop.querySelector(".grad-add-stop") !== null, true);

      // Select stop 1 and click "Remove stop" action button.
      shell.pop.querySelectorAll(".grad-stop-swatch")[1].click();
      assert.equal(shell.pop.querySelector(".grad-action-btn").textContent, "Remove stop");
      shell.pop.querySelector(".grad-action-btn").click();
      assert.equal(rule.color2, undefined);
      assert.equal(shell.pop.querySelector(".grad-action-btn").textContent, "Clear color");
      assert.equal(changes >= 4, true);

      // Clear color at stop 0 clears all stops in gradient mode.
      rule.color2 = "purple";
      rule.color3 = "cyan";
      shell.pop.querySelector(".grad-action-btn").click();
      assert.equal(rule.color, undefined);
      assert.equal(rule.color2, undefined);
      assert.equal(rule.color3, undefined);
    } finally {
      shell.close();
    }
  });

  it("hides gradient UI in none mode and preserves saved secondary stops on Clear", (t) => {
    installTestDom(t);
    const rule = { name: "Read", color: "blue", color2: "purple", color3: "cyan" };
    const swatch = makeNode("div");

    const shell = openRuleColorPopover(rule, swatch, {
      gradientStyle: "none",
      minimalStyle: true,
    });
    try {
      assert.equal(shell.pop.classList.contains("zao-rule-popover-minimal"), true);
      assert.equal(shell.pop.querySelector(".zao-pop-minimal-hint") !== null, true);
      assert.equal(shell.pop.querySelector(".grad-preview-bar"), null);
      assert.equal(shell.pop.querySelector(".grad-stops-row"), null);
      assertNoNestedButtons(shell.pop);

      const actionBtn = shell.pop.querySelector(".grad-action-btn");
      assert.equal(actionBtn.textContent, "Clear");
      actionBtn.click();

      assert.equal(rule.color, undefined);
      assert.equal(rule.color2, "purple");
      assert.equal(rule.color3, "cyan");
    } finally {
      shell.close();
    }
  });

  it("refreshes stop swatches and add-stop button when hexInput is cleared, compacting stop 2 when stop 3 exists", (t) => {
    installTestDom(t);
    const rule = { name: "Dev", color: "blue", color2: "purple", color3: "cyan" };
    const swatch = makeNode("div");

    const shell = openRuleColorPopover(rule, swatch, {
      gradientStyle: "left-right",
      minimalStyle: false,
    });
    try {
      // Initially 3 stops -> '+' button is absent.
      assert.equal(shell.pop.querySelectorAll(".grad-stop-slot").length, 3);
      assert.equal(shell.pop.querySelector(".grad-add-stop"), null);

      // Select stop 2 (color2) and clear hexInput -> color3 compacts into color2 and '+' re-appears.
      shell.pop.querySelectorAll(".grad-stop-swatch")[1].click();
      const hexInput = shell.pop.querySelector(".zao-color-hex");
      assert.equal(hexInput.value, "purple");
      hexInput.value = "";
      hexInput.dispatchEvent({ type: "input" });

      assert.equal(rule.color2, "cyan");
      assert.equal(rule.color3, undefined);
      assert.equal(shell.pop.querySelectorAll(".grad-stop-slot").length, 2);
      assert.equal(shell.pop.querySelector(".grad-add-stop") !== null, true);
      assert.equal(hexInput.value, "cyan");

      // Clear stop 2 again when no stop 3 exists -> stop 2 swatch updates to .is-empty and '+' stays visible.
      hexInput.value = "";
      hexInput.dispatchEvent({ type: "input" });
      assert.equal(rule.color2, undefined);
      const stop2Swatch = shell.pop.querySelectorAll(".grad-stop-swatch")[1];
      assert.equal(stop2Swatch.classList.contains("is-empty"), true);
      assert.equal(shell.pop.querySelector(".grad-add-stop") !== null, true);
    } finally {
      shell.close();
    }
  });
});

describe("widget.mjs Group Rules QoL", () => {
  it("detects case-insensitive duplicates on +@ and +T without mutating the rule", (t) => {
    installTestDom(t);
    const { restore } = installMockServices({
      [CONFIG.GRADIENT_STYLE_PREF]: "none",
    });
    t.after(restore);

    const rules = [
      { name: "Dev", domains: ["GitHub.com"], titleTerms: ["Pull Request"], matchOrder: [] },
    ];
    const editor = buildRulesEditor(rules);
    assert.equal(
      editor.querySelector(".zao-order-hint")?.textContent,
      "Drag rows to reorder (top rules match first)",
    );

    // Test +@ domain duplicate.
    editor.querySelector(".zao-domain-add").click();
    const domainInput = editor.querySelector(".zao-pill-input");
    assert.equal(domainInput.placeholder, "example.com");
    domainInput.value = "github.com";
    pressKey(domainInput, "Enter");

    assert.equal(editor.querySelector(".zao-pill-input"), domainInput);
    assert.equal(domainInput.classList.contains("is-dup-pulse"), true);
    assert.equal(domainInput._selected, true);
    const domainHint = editor.querySelector(".zao-dup-hint");
    assert.equal(domainHint.getAttribute("role"), "status");
    assert.equal(domainHint.textContent, "Already in this rule");
    assert.deepEqual(rules[0].domains, ["GitHub.com"]);
    assert.deepEqual(rules[0].matchOrder, []);
    pressKey(domainInput, "Escape");

    // Test +T title duplicate.
    editor.querySelector(".zao-title-add").click();
    const titleInput = editor.querySelector(".zao-pill-input");
    assert.equal(titleInput.placeholder, "Title text");
    titleInput.value = "pull request";
    pressKey(titleInput, "Enter");

    assert.equal(editor.querySelector(".zao-pill-input"), titleInput);
    assert.equal(titleInput.classList.contains("is-dup-pulse"), true);
    assert.equal(editor.querySelector(".zao-dup-hint").textContent, "Already in this rule");
    assert.deepEqual(rules[0].titleTerms, ["Pull Request"]);
    pressKey(titleInput, "Escape");
  });

  it("requires Remove? confirm on non-empty rules (cancels on Escape and outside click) and deletes blank rules immediately", (t) => {
    const { doc, body } = installTestDom(t);
    const { restore } = installMockServices({});
    t.after(restore);

    const rules = [
      { name: "Dev", domains: ["github.com"], titleTerms: [] },
      { name: "", domains: [], titleTerms: [] },
    ];
    const editor = buildRulesEditor(rules);
    assert.equal(
      editor.querySelector(".zao-order-hint")?.textContent,
      "Drag rows to reorder (top rules match first)",
    );
    body.appendChild(editor);

    // Non-empty rule: first click shows Remove?, Escape cancels.
    editor.querySelectorAll(".zao-remove-row")[0].click();
    assert.equal(rules.length, 2);
    assert.equal(editor.querySelector(".zao-remove-confirm").textContent, "Remove?");
    doc.dispatchEvent({ type: "keydown", key: "Escape" });
    assert.equal(editor.querySelector(".zao-remove-confirm"), null);
    assert.equal(rules.length, 2);

    // Non-empty rule: outside click cancels.
    editor.querySelectorAll(".zao-remove-row")[0].click();
    assert.equal(editor.querySelector(".zao-remove-confirm") !== null, true);
    doc.dispatchEvent({ type: "click", target: body });
    assert.equal(editor.querySelector(".zao-remove-confirm"), null);
    assert.equal(rules.length, 2);

    // Non-empty rule: second click deletes.
    editor.querySelectorAll(".zao-remove-row")[0].click();
    editor.querySelector(".zao-remove-confirm").click();
    assert.equal(rules.length, 1);
    assert.equal(rules[0].name, "");

    // Blank rule: deletes immediately without Remove?.
    editor.querySelector(".zao-remove-row").click();
    assert.equal(editor.querySelector(".zao-remove-confirm"), null);
    assert.equal(rules.length, 0);
  });

  it("appends quiet multi-stop note on backup import only when gradient-style is none and updates summary on _zaoRefresh", async (t) => {
    const confirmMessages = [];
    const { docEl } = installTestDom(t, {
      confirmImpl: (msg) => {
        confirmMessages.push(msg);
        return true;
      },
    });
    const { prefs, restore } = installMockServices({
      [CONFIG.GRADIENT_STYLE_PREF]: "none",
      [CONFIG.RULES_PREF]: JSON.stringify([]),
    });
    t.after(restore);

    const section = buildBackupRestoreSection();
    const summary = section.querySelector(".zao-backup-summary");
    assert.equal(summary.textContent, "0 rules \u00b7 0 skipped sites \u00b7 0 icons");

    const runImport = async (payload) => {
      const buttons = section.querySelectorAll(".zao-backup-btn");
      buttons[1].click();
      const picker = docEl.querySelectorAll("input").at(-1);
      picker.files = [{ text: async () => JSON.stringify(payload) }];
      picker.dispatchEvent({ type: "change" });
      await flushMicrotasks();
    };

    const multiStopBackup = {
      rules: [
        { name: "Dev", color: "blue", color2: "purple", domains: ["github.com"] },
      ],
      skipDomains: ["localhost"],
      customIcons: [],
    };
    await runImport(multiStopBackup);
    assert.match(
      confirmMessages.at(-1),
      /Note: gradient colors were saved, but Gradient Style is currently None\./,
    );
    assert.equal(summary.textContent, "1 rule \u00b7 1 skipped site \u00b7 0 icons");

    // In gradient mode, the quiet note must not appear.
    prefs.setStringPref(CONFIG.GRADIENT_STYLE_PREF, "left-right");
    await runImport(multiStopBackup);
    assert.doesNotMatch(
      confirmMessages.at(-1),
      /Note: gradient colors were saved/,
    );

    // _zaoRefresh picks up external pref changes.
    prefs.setStringPref(CONFIG.SKIP_DOMAINS_PREF, JSON.stringify(["a.com", "b.com"]));
    section._zaoRefresh();
    assert.equal(summary.textContent, "1 rule \u00b7 2 skipped sites \u00b7 0 icons");
  });

  it("repaints swatches via _zaoSyncSwatches when gradient-style or minimal-style prefs change", (t) => {
    installStubCSS(t);
    const { body } = installTestDom(t);
    const { prefs, restore } = installMockServices({
      [CONFIG.GRADIENT_STYLE_PREF]: "none",
      [CONFIG.MINIMAL_STYLE_PREF]: false,
      [CONFIG.GRADIENT_STYLE_MIGRATED_PREF]: true,
      [CONFIG.RULES_PREF]: JSON.stringify([
        { name: "Dev", color: "blue", color2: "purple", color3: "cyan", domains: ["github.com"] },
      ]),
    });
    t.after(restore);

    // Build a minimal Sine dialog skeleton containing a "Group Rules" separator.
    const dialog = makeNode("dialog");
    dialog.className = "sineItemPreferenceDialog";
    const content = makeNode("div");
    content.className = "sineItemPreferenceDialogContent";
    const sep = makeNode("div");
    const label = makeNode("div");
    label.className = "separator-label";
    label.textContent = "Group Rules"; // dupe:allow Sine separator label fixture under test
    sep.appendChild(label);
    content.appendChild(sep);
    dialog.appendChild(content);
    body.appendChild(dialog);

    setupSettingsObserver();

    const editor = dialog.querySelector(".zao-rules-editor");
    assert.equal(editor !== null, true);
    const swatch = editor.querySelector(".zao-swatch");
    assert.equal(swatch.style.background, bgForName("blue"));

    // Switch gradient-style to radial: swatch repaints in place with 3 stops.
    prefs.setStringPref(CONFIG.GRADIENT_STYLE_PREF, "radial");
    assert.equal(
      swatch.style.background,
      buildGradientCss(
        [bgForName("blue"), bgForName("purple"), bgForName("cyan")],
        "radial",
      ),
    );
    assert.equal(editor.querySelector(".zao-swatch"), swatch);

    // Toggle minimal-style: observer invokes _zaoSyncSwatches without throwing or rebuilding.
    let syncCalls = 0;
    const origSync = editor._zaoSyncSwatches;
    editor._zaoSyncSwatches = () => {
      syncCalls += 1;
      origSync();
    };
    prefs.setBoolPref(CONFIG.MINIMAL_STYLE_PREF, true);
    assert.equal(syncCalls, 1);
    assert.equal(swatch.classList.contains("is-minimal"), true);

    // Switch back to none: swatch reverts to solid color1.
    prefs.setStringPref(CONFIG.GRADIENT_STYLE_PREF, "none");
    assert.equal(syncCalls, 2);
    assert.equal(swatch.style.background, bgForName("blue"));
  });

  it("does not re-render or detach swatch during self-writes from openRuleColorPopover", (t) => {
    const { doc, body } = installTestDom(t);
    const { prefs, restore } = installMockServices({
      [CONFIG.GRADIENT_STYLE_PREF]: "left-right",
      [CONFIG.MINIMAL_STYLE_PREF]: false,
    });
    t.after(restore);

    // Key order intentionally differs from cleanRule() output (icon/matchOrder before domains)
    // so an unguarded rulesPrefObserver would see JSON inequality and call render().
    const rules = [
      {
        name: "Dev",
        icon: "🛠️",
        matchOrder: [{ type: "domain", value: "github.com" }],
        color: "blue",
        color2: "purple",
        color3: "cyan",
        domains: ["github.com"],
        titleTerms: [],
      },
    ];
    const editor = buildRulesEditor(rules);
    assert.equal(
      editor.querySelector(".zao-order-hint")?.textContent,
      "Drag rows to reorder (top rules match first)",
    );
    body.appendChild(editor);

    const swatch = editor.querySelector(".zao-swatch");
    swatch.click();
    const pop = doc.querySelector(".zao-rule-popover");
    assert.equal(pop !== null, true);

    // Edit stop 1 via preset click: swatch must stay mounted (not replaced by render()).
    const greenDot = pop.querySelector('.zao-preset[data-zao-color="green"]');
    const dot = greenDot || pop.querySelectorAll(".zao-preset").find((p) => p.dataset.zaoColor === "green");
    assert.equal(Boolean(dot), true);
    dot.click();

    assert.equal(editor.querySelector(".zao-swatch"), swatch);
    assert.equal(rules[0].color, "green");

    // Clear stop 2 on a 3-stop rule via hexInput: swatch stays attached and subsequent edits persist.
    pop.querySelectorAll(".grad-stop-swatch")[1].click();
    const hexInput = pop.querySelector(".zao-color-hex");
    hexInput.value = "";
    hexInput.dispatchEvent({ type: "input" });

    assert.equal(editor.querySelector(".zao-swatch"), swatch);
    assert.equal(rules[0].color2, "cyan");
    assert.equal(rules[0].color3, undefined);

    // Subsequent edit in the same open popover must still mutate the live rule and persist.
    hexInput.value = "#123456";
    hexInput.dispatchEvent({ type: "input" });

    assert.equal(editor.querySelector(".zao-swatch"), swatch);
    const persisted = JSON.parse(prefs.getStringPref(CONFIG.RULES_PREF, "[]"));
    assert.equal(persisted[0].color, "green");
    assert.equal(persisted[0].color2, "#123456");
    assert.equal(persisted[0].icon, "🛠️");
    assert.deepEqual(persisted[0].matchOrder, [{ type: "domain", value: "github.com" }]);

    pressKey(hexInput, "Escape");
  });
});
