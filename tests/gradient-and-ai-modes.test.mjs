import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  BUILD_VERSION,
  CONFIG,
  DEFAULT_GRADIENT_STYLE,
  GRADIENT_STYLE_KEYS,
  GRADIENT_STYLE_MIGRATED_PREF,
  HTML_NS,
  bgForName,
  buildGradientCss,
  getRuleStops,
} from "../modules/config.mjs";
import {
  getGradientStyle,
  migrateGradientStylePref,
  readRulesPref,
  sanitizeRules,
} from "../modules/rules.mjs";
import {
  AI_NEW_GROUP_OPTIONS,
  applyAIIntentPreset,
  detectAIIntentPreset,
  getEffectiveNewGroupBehavior,
  getTitleLearningPauseReason,
  getWandSummary,
} from "../modules/ai-engine-fields.mjs";
import {
  GROUP_STYLE_CLASSES,
  GROUP_STYLE_PROPS,
  applyGroupAppearance,
  findGroupByLabel,
} from "../modules/groups.mjs";
import {
  openPopoverShell,
  swatchBackground,
  updateSwatchAppearance,
} from "../modules/color-picker.mjs";
import { applyPass2 } from "../modules/ai.mjs";
import {
  handleOrganizeClick,
  resetActiveRunForTests,
} from "../modules/click-handler.mjs";
import {
  hasUndoSnapshot,
  resetUndoSnapshotsForTests,
  undoLastOrganize,
} from "../modules/undo.mjs";
import { createFakeZenEnv } from "./helpers/fake-gbrowser.mjs";
import { installMockServices } from "./helpers/mock-prefs.mjs";
import { makeAttrs, makeClassList } from "./helpers/mock-dom.mjs";

const TL_SIMPLE = "review-save-simple"; // dupe:allow canonical title-learning pref value under test
const TL_COMPLEX = "review-save-complex"; // dupe:allow canonical title-learning pref value under test

const makeListenerRegistry = () => {
  const byType = new Map();
  return {
    addEventListener(type, fn) {
      let bucket = byType.get(type);
      if (!bucket) {
        bucket = new Set();
        byType.set(type, bucket);
      }
      bucket.add(fn);
    },
    removeEventListener(type, fn) {
      byType.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(byType.get(event.type) || [])]) fn(event);
    },
  };
};

const makeSwatch = () => ({
  style: { background: "", left: "", top: "" },
  classList: makeClassList(),
  title: "",
  focus() {},
});

const makePopoverElement = (tagName) => {
  const children = [];
  const attrs = makeAttrs();
  const classList = makeClassList();
  const dataset = {};
  const style = { background: "", left: "", top: "" };
  const events = makeListenerRegistry();

  const matchesSimple = (node, selector) => {
    if (!node) return false;
    if (selector.startsWith(".")) {
      return node.classList?.contains(selector.slice(1)) || false;
    }
    return node.tagName === selector.toLowerCase();
  };

  const collect = (node, selector, out) => {
    for (const child of node.children || []) {
      if (matchesSimple(child, selector)) out.push(child);
      collect(child, selector, out);
    }
  };

  const el = {
    tagName: tagName.toLowerCase(),
    children,
    parentNode: null,
    classList,
    dataset,
    style,
    title: "",
    textContent: "",
    value: "",
    get className() {
      return attrs.getAttribute("class") || "";
    },
    set className(val) {
      const names = String(val || "")
        .split(/\s+/)
        .filter(Boolean);
      const prev = (attrs.getAttribute("class") || "")
        .split(/\s+/)
        .filter(Boolean);
      for (const name of prev) classList.remove(name);
      for (const name of names) classList.add(name);
      attrs.setAttribute("class", names.join(" "));
    },
    setAttribute(name, value) {
      attrs.setAttribute(name, value);
      if (name === "class") {
        const names = String(value || "")
          .split(/\s+/)
          .filter(Boolean);
        for (const cls of names) classList.add(cls);
      }
    },
    getAttribute: attrs.getAttribute,
    removeAttribute: attrs.removeAttribute,
    hasAttribute: attrs.hasAttribute,
    appendChild(child) {
      if (!child) return child;
      child.parentNode = el;
      children.push(child);
      return child;
    },
    remove() {
      if (!el.parentNode) return;
      const idx = el.parentNode.children.indexOf(el);
      if (idx !== -1) el.parentNode.children.splice(idx, 1);
      el.parentNode = null;
    },
    contains(target) {
      if (target === el) return true;
      return children.some((child) => child.contains?.(target));
    },
    ...events,
    querySelector(selector) {
      const hits = [];
      collect(el, selector, hits);
      return hits[0] || null;
    },
    querySelectorAll(selector) {
      const hits = [];
      collect(el, selector, hits);
      return hits;
    },
    closest() {
      return null;
    },
    getBoundingClientRect() {
      return { left: 120, top: 200, right: 144, bottom: 224, width: 24, height: 24 };
    },
    focus() {},
    select() {},
  };
  return el;
};

const installPopoverDom = (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const body = makePopoverElement("body");
  const documentElement = { clientWidth: 1024 };
  const docListeners = new Map();

  const fakeDoc = {
    body,
    documentElement,
    createElementNS(ns, tag) {
      assert.equal(ns, HTML_NS);
      return makePopoverElement(tag);
    },
    querySelectorAll(selector) {
      return body.querySelectorAll(selector);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
  };

  globalThis.document = fakeDoc;
  globalThis.window = { innerWidth: 1024 };
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  });

  return { body, fakeDoc };
};

const setupGroupEnv = (t, prefsSeed = {}) => {
  const { prefs, restore: restorePrefs } = installMockServices(prefsSeed);
  t.after(restorePrefs);
  const env = createFakeZenEnv({
    workspaces: ["ws-a"],
    activeWorkspace: "ws-a",
  });
  const restoreEnv = env.install();
  t.after(() => {
    resetActiveRunForTests();
    resetUndoSnapshotsForTests();
    restoreEnv();
  });
  return { prefs, env };
};

const makeTabInfo = (tab, url, id = 1) => ({
  id,
  title: tab.getAttribute("label") || "Tab",
  url,
  hostname: new URL(url).hostname,
  currentGroup: null,
  _tab: tab,
});

describe("3-stop gradient config helpers & rule sanitization", () => {
  it("exports none default, expected style keys, and migration pref key", () => {
    assert.equal(DEFAULT_GRADIENT_STYLE, "none");
    assert.equal(CONFIG.GRADIENT_STYLE_MIGRATED_PREF, GRADIENT_STYLE_MIGRATED_PREF);
    assert.equal(GRADIENT_STYLE_MIGRATED_PREF, "extensions.zen-auto-organize.gradient-style-migrated");
    assert.deepEqual(GRADIENT_STYLE_KEYS, [
      "none",
      "left-right",
      "right-left",
      "top-bottom",
      "bottom-top",
      "diagonal-down",
      "diagonal-up",
      "radial",
    ]);
    assert.ok(typeof BUILD_VERSION === "string" && BUILD_VERSION.length > 0);
  });

  it("buildGradientCss handles none, < 2 stops, 2/3-stop linear, radial center, and prototype keys", () => {
    assert.equal(buildGradientCss(["red", "blue"], "none"), "");
    assert.equal(buildGradientCss(["red"], "left-right"), "");
    assert.equal(buildGradientCss([], "left-right"), "");
    assert.equal(buildGradientCss(["red", "", null], "left-right"), "");
    assert.equal(buildGradientCss(["red", "blue"], "left-right"), "linear-gradient(90deg, red, blue)");
    assert.equal(
      buildGradientCss(["red", "green", "blue"], "diagonal-down"),
      "linear-gradient(135deg, red, green, blue)",
    );
    assert.equal(
      buildGradientCss(["red", "green", "blue"], "radial"),
      "radial-gradient(circle at center, red, green, blue)",
    );
    assert.equal(
      buildGradientCss(["red", "blue"], "toString"),
      "linear-gradient(90deg, red, blue)",
    );
    assert.equal(
      buildGradientCss(["red", "blue"], "__proto__"),
      "linear-gradient(90deg, red, blue)",
    );
    assert.equal(buildGradientCss(["red", "blue"]), "");
  });

  it("getRuleStops extracts non-empty string stops in order", () => {
    assert.deepEqual(getRuleStops(null), []);
    assert.deepEqual(
      getRuleStops({ color: "blue", color2: "   ", color3: "#123456" }),
      ["blue", "#123456"],
    );
    assert.deepEqual(
      getRuleStops({ color: "blue", color2: "purple", color3: "cyan" }),
      ["blue", "purple", "cyan"],
    );
    assert.deepEqual(
      getRuleStops({ color: 42, color2: "purple", color3: null }),
      ["purple"],
    );
  });

  it("sanitizeRules retains valid color3, drops invalid color3, compacts color3 to color2, and leaves cleared color empty", () => {
    const cleaned = sanitizeRules([
      { name: "Three", domains: ["a.test"], color: "blue", color2: "purple", color3: "#abcdef" },
      { name: "BadThird", domains: ["b.test"], color: "blue", color2: "purple", color3: "nope" },
      { name: "Compact", domains: ["c.test"], color: "blue", color3: "cyan" },
      { name: "CompactNoFirst", domains: ["d.test"], color3: "green" },
      { name: "ClearedPrimary", domains: ["e.test"], color2: "purple", color3: "cyan" },
    ]);

    assert.deepEqual(
      cleaned.map(({ name, color, color2, color3 }) => ({ name, color, color2, color3 })),
      [
        { name: "Three", color: "blue", color2: "purple", color3: "#abcdef" },
        { name: "BadThird", color: "blue", color2: "purple", color3: undefined },
        { name: "Compact", color: "blue", color2: "cyan", color3: undefined },
        { name: "CompactNoFirst", color: undefined, color2: "green", color3: undefined },
        { name: "ClearedPrimary", color: undefined, color2: "purple", color3: "cyan" },
      ],
    );
    assert.equal("color" in cleaned[4], false);
  });
});

describe("applyGroupAppearance and gradient migration", () => {
  it("none mode does not fall back to color2/color3 when color is cleared and never leaks gradient markers", (t) => {
    const { env } = setupGroupEnv(t, { [CONFIG.GRADIENT_STYLE_PREF]: "none" });
    const group = env.addGroup("ws-a", { label: "Dev", color: "green" });
    group.classList.add(GROUP_STYLE_CLASSES.hasGradient);
    group.style.setProperty(GROUP_STYLE_PROPS.gradient, "linear-gradient(90deg, red, blue)");

    applyGroupAppearance(group, { name: "Dev", domains: ["a.test"], color2: "purple", color3: "cyan" });
    assert.equal(group.style.getPropertyValue(GROUP_STYLE_PROPS.color), "");
    assert.equal(group.classList.contains(GROUP_STYLE_CLASSES.hasGradient), false);
    assert.equal(group.style.getPropertyValue(GROUP_STYLE_PROPS.gradient), "");

    applyGroupAppearance(group, { name: "Dev", domains: ["a.test"], color: "blue", color2: "purple", color3: "cyan" });
    assert.equal(group.style.getPropertyValue(GROUP_STYLE_PROPS.color), "var(--tab-group-blue)");
    assert.equal(group.classList.contains(GROUP_STYLE_CLASSES.hasGradient), false);
    assert.equal(group.style.getPropertyValue(GROUP_STYLE_PROPS.gradient), "");
  });

  it("applies 3-stop linear and radial gradients when gradient style is enabled", (t) => {
    const { prefs, env } = setupGroupEnv(t, { [CONFIG.GRADIENT_STYLE_PREF]: "left-right" });
    const group = env.addGroup("ws-a", { label: "Dev" });
    const rule = { name: "Dev", domains: ["a.test"], color: "blue", color2: "purple", color3: "#123456" };

    applyGroupAppearance(group, rule);
    assert.equal(group.classList.contains(GROUP_STYLE_CLASSES.hasGradient), true);
    assert.equal(
      group.style.getPropertyValue(GROUP_STYLE_PROPS.gradient),
      `linear-gradient(90deg, ${bgForName("blue")}, ${bgForName("purple")}, #123456)`,
    );

    prefs.setStringPref(CONFIG.GRADIENT_STYLE_PREF, "radial");
    applyGroupAppearance(group, rule);
    assert.equal(
      group.style.getPropertyValue(GROUP_STYLE_PROPS.gradient),
      `radial-gradient(circle at center, ${bgForName("blue")}, ${bgForName("purple")}, #123456)`,
    );
  });

  it("migrateGradientStylePref handles unset, Sine pre-written none, already migrated, explicit, and 1-stop cases", (t) => {
    const multiStopRules = JSON.stringify([
      { name: "Dev", domains: ["a.test"], color: "blue", color2: "purple" },
    ]);
    const thirdStopOnlyRules = JSON.stringify([
      { name: "Dev", domains: ["a.test"], color: "blue", color3: "cyan" },
    ]);
    const singleStopRules = JSON.stringify([
      { name: "Dev", domains: ["a.test"], color: "blue" },
    ]);

    const cases = [
      {
        label: "unset pref + multi-stop rule -> left-right + sets flag",
        seed: { [CONFIG.RULES_PREF]: multiStopRules },
        expectMigrated: true,
        expectStyle: "left-right",
      },
      {
        label: "unset pref + color3-only rule -> left-right + sets flag",
        seed: { [CONFIG.RULES_PREF]: thirdStopOnlyRules },
        expectMigrated: true,
        expectStyle: "left-right",
      },
      {
        label: "user pref none + flag unset + multi-stop rule -> left-right + sets flag",
        seed: {
          [CONFIG.RULES_PREF]: multiStopRules,
          [CONFIG.GRADIENT_STYLE_PREF]: "none",
        },
        expectMigrated: true,
        expectStyle: "left-right",
      },
      {
        label: "user pref none + flag true + multi-stop rule -> preserves none",
        seed: {
          [CONFIG.RULES_PREF]: multiStopRules,
          [CONFIG.GRADIENT_STYLE_PREF]: "none",
          [GRADIENT_STYLE_MIGRATED_PREF]: true,
        },
        expectMigrated: false,
        expectStyle: "none",
      },
      {
        label: "explicit radial + flag unset -> preserves radial + sets flag",
        seed: {
          [CONFIG.RULES_PREF]: multiStopRules,
          [CONFIG.GRADIENT_STYLE_PREF]: "radial",
        },
        expectMigrated: false,
        expectStyle: "radial",
      },
      {
        label: "explicit diagonal-down + flag unset -> preserves diagonal-down + sets flag",
        seed: {
          [CONFIG.RULES_PREF]: multiStopRules,
          [CONFIG.GRADIENT_STYLE_PREF]: "diagonal-down",
        },
        expectMigrated: false,
        expectStyle: "diagonal-down",
      },
      {
        label: "1-stop rules + unset pref -> leaves none + sets flag",
        seed: { [CONFIG.RULES_PREF]: singleStopRules },
        expectMigrated: false,
        expectStyle: "none",
      },
    ];

    for (const tc of cases) {
      const { prefs, restore } = installMockServices(tc.seed);
      try {
        assert.equal(migrateGradientStylePref(), tc.expectMigrated, tc.label);
        assert.equal(getGradientStyle(), tc.expectStyle, tc.label);
        assert.equal(prefs.getBoolPref(GRADIENT_STYLE_MIGRATED_PREF, false), true, tc.label);
        assert.equal(migrateGradientStylePref(), false, `${tc.label} (idempotent)`);
      } finally {
        restore();
      }
    }
    void t;
  });
});

describe("undo 3-stop gradient snapshot and restore round-trip", () => {
  it("restores 3-stop gradient and none mode cleanly across organize and undo", async (t) => {
    const rules = [
      { name: "Dev", domains: ["github.com"], color: "blue", color2: "purple", color3: "#123456" },
    ];
    const { prefs, env } = setupGroupEnv(t, {
      [CONFIG.AI_ENGINE_PREF]: "off",
      [CONFIG.SORT_BY_RULE_ORDER_PREF]: false,
      [CONFIG.GRADIENT_STYLE_PREF]: "left-right",
      [CONFIG.RULES_PREF]: JSON.stringify(rules),
    });

    const devGroup = env.addGroup("ws-a", { label: "Dev", color: "green" });
    env.addTab("ws-a", { url: "https://github.com/repo", title: "GH", group: devGroup });

    const assertGroupGradient = (expectedCss) => {
      assert.equal(devGroup.classList.contains(GROUP_STYLE_CLASSES.hasGradient), Boolean(expectedCss));
      assert.equal(devGroup.style.getPropertyValue(GROUP_STYLE_PROPS.gradient), expectedCss);
    };

    const expectedThreeStop = `linear-gradient(90deg, ${bgForName("blue")}, ${bgForName("purple")}, #123456)`;

    await handleOrganizeClick({ now: () => 1000 });
    assert.equal(hasUndoSnapshot("ws-a"), true);
    assertGroupGradient(expectedThreeStop);

    assert.equal(undoLastOrganize("ws-a").undone, true);
    assertGroupGradient("");
    assert.equal(devGroup.color, "green");

    await handleOrganizeClick({ now: () => 2000 });
    assertGroupGradient(expectedThreeStop);

    prefs.setStringPref(CONFIG.GRADIENT_STYLE_PREF, "none");
    await handleOrganizeClick({ now: () => 3000 });
    assertGroupGradient("");

    assert.equal(undoLastOrganize("ws-a").undone, true);
    assertGroupGradient(expectedThreeStop);
  });
});

describe("applyPass2 prompt + always-add guard and color3 preservation", () => {
  it("never saves domain additions for open DOM groups or missing-DOM saved rule groups in prompt mode", (t) => {
    const initialRules = [
      { name: "OpenRule", domains: ["open.test"], color: "blue", color2: "purple", color3: "cyan" },
      { name: "MissingRule", domains: ["missing.test"], color: "green", color2: "yellow", color3: "#abcdef" },
    ];
    const { env } = setupGroupEnv(t, {
      [CONFIG.AI_ENGINE_PREF]: "ollama",
      [CONFIG.AI_EXISTING_BEHAVIOR_PREF]: "always-add",
      [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "prompt",
      [CONFIG.RULES_PREF]: JSON.stringify(initialRules),
    });

    env.addGroup("ws-a", { label: "OpenRule", color: "blue" });
    const tabOpen = env.addTab("ws-a", { url: "https://new-open.test/a", title: "Open Match" });
    const tabMissing = env.addTab("ws-a", { url: "https://new-missing.test/a", title: "Missing Match" });

    const res = applyPass2(
      {
        assignedToExisting: [
          { groupName: "OpenRule", tabInfo: makeTabInfo(tabOpen, "https://new-open.test/a", 1) },
          { groupName: "MissingRule", tabInfo: makeTabInfo(tabMissing, "https://new-missing.test/a", 2) },
        ],
        newGroups: [],
        rulePatches: [],
      },
      "ws-a",
      initialRules,
    );

    assert.equal(res.movedToExisting, 2);
    assert.equal(res.rulesGrown, 0);
    assert.ok(findGroupByLabel("MissingRule", "ws-a"));

    const saved = readRulesPref();
    assert.deepEqual(saved[0].domains, ["open.test"]);
    assert.deepEqual(saved[1].domains, ["missing.test"]);
    assert.equal(saved[0].color3, "cyan");
    assert.equal(saved[1].color3, "#abcdef");
  });

  it("preserves color3 when applyPass2 clones and saves rules in auto-add mode", (t) => {
    const initialRules = [
      { name: "OpenRule", domains: ["open.test"], color: "blue", color2: "purple", color3: "#123456" },
    ];
    const { env } = setupGroupEnv(t, {
      [CONFIG.AI_ENGINE_PREF]: "ollama",
      [CONFIG.AI_EXISTING_BEHAVIOR_PREF]: "always-add",
      [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "auto-add",
      [CONFIG.RULES_PREF]: JSON.stringify(initialRules),
    });

    env.addGroup("ws-a", { label: "OpenRule", color: "blue" });
    const tabOpen = env.addTab("ws-a", { url: "https://extra.test/a", title: "Extra" });

    const res = applyPass2(
      {
        assignedToExisting: [
          { groupName: "OpenRule", tabInfo: makeTabInfo(tabOpen, "https://extra.test/a", 1) },
        ],
        newGroups: [],
        rulePatches: [],
      },
      "ws-a",
      initialRules,
    );

    assert.equal(res.rulesGrown, 1);
    const saved = readRulesPref();
    assert.deepEqual(saved[0].domains, ["open.test", "extra.test"]);
    assert.equal(saved[0].color3, "#123456");
  });
});

describe("Proposal B pure AI mode helpers and all 12 getWandSummary outcomes", () => {
  it("keeps identify-only under Local and coerces only prompt to auto-add", () => {
    assert.equal(AI_NEW_GROUP_OPTIONS.local.has("identify-only"), true);
    assert.equal(AI_NEW_GROUP_OPTIONS.local.has("prompt"), false);
    assert.equal(getEffectiveNewGroupBehavior("local", "identify-only"), "identify-only");
    assert.equal(getEffectiveNewGroupBehavior("local", "prompt"), "auto-add");
  });

  it("detectAIIntentPreset and applyAIIntentPreset cover presets, customForced, and rebuild preview toggle", () => {
    assert.equal(
      detectAIIntentPreset({ engine: "local", newGroupBehavior: "auto-add", customForced: true }),
      "custom",
    );
    assert.equal(
      detectAIIntentPreset({ engine: "local", newGroupBehavior: "auto-add" }),
      "review-learn",
    );
    assert.equal(
      detectAIIntentPreset({ engine: "local", newGroupBehavior: "prompt" }),
      "review-learn",
    );
    assert.equal(
      detectAIIntentPreset({ engine: "ollama", newGroupBehavior: "auto-add", existingBehavior: "always-add" }),
      "review-learn",
    );
    assert.equal(
      detectAIIntentPreset({ engine: "ollama", newGroupBehavior: "auto-add", existingBehavior: "transient" }),
      "custom",
    );
    assert.equal(
      detectAIIntentPreset({ engine: "local", newGroupBehavior: "transient" }),
      "sort-once",
    );
    assert.equal(
      detectAIIntentPreset({ engine: "ollama", newGroupBehavior: "transient", existingBehavior: "transient" }),
      "sort-once",
    );
    assert.equal(
      detectAIIntentPreset({ engine: "ollama", newGroupBehavior: "transient", existingBehavior: "always-add" }),
      "custom",
    );
    assert.equal(
      detectAIIntentPreset({ engine: "ollama", newGroupBehavior: "identify-only" }),
      "fresh-rebuild",
    );
    assert.equal(
      detectAIIntentPreset({ engine: "local", newGroupBehavior: "fresh-categories" }),
      "fresh-rebuild",
    );

    assert.deepEqual(applyAIIntentPreset("review-learn", { engine: "local" }), {
      customForced: false,
      newGroupBehavior: "auto-add",
    });
    assert.deepEqual(applyAIIntentPreset("review-learn", { engine: "ollama" }), {
      customForced: false,
      newGroupBehavior: "auto-add",
      existingBehavior: "always-add",
    });
    assert.deepEqual(applyAIIntentPreset("sort-once", { engine: "local" }), {
      customForced: false,
      newGroupBehavior: "transient",
    });
    assert.deepEqual(applyAIIntentPreset("sort-once", { engine: "ollama" }), {
      customForced: false,
      newGroupBehavior: "transient",
      existingBehavior: "transient",
    });
    assert.deepEqual(applyAIIntentPreset("fresh-rebuild", { engine: "ollama", lastRebuildPreview: true }), {
      customForced: false,
      newGroupBehavior: "identify-only",
    });
    assert.deepEqual(applyAIIntentPreset("fresh-rebuild", { engine: "local", lastRebuildPreview: false }), {
      customForced: false,
      newGroupBehavior: "fresh-categories",
    });
    assert.deepEqual(applyAIIntentPreset("custom", { engine: "ollama" }), {
      customForced: true,
    });
  });

  it("getTitleLearningPauseReason covers all 3 Ollama pause reasons and active/non-Ollama null cases", () => {
    const autoTidyPause = "Paused while Auto-Tidying all tabs. Your choice stays saved.";
    const promptPause = "Paused in Zen edit dialog mode because no preview modal runs. Your choice stays saved.";
    const transientPause = "Paused while sorting once without saving. Your choice stays saved.";

    assert.equal(getTitleLearningPauseReason({ engine: "local", newGroupBehavior: "fresh-categories" }), null);
    assert.equal(getTitleLearningPauseReason({ engine: "off", newGroupBehavior: "prompt" }), null);
    assert.equal(getTitleLearningPauseReason({ engine: "ollama", newGroupBehavior: "identify-only" }), autoTidyPause);
    assert.equal(getTitleLearningPauseReason({ engine: "ollama", newGroupBehavior: "fresh-categories" }), autoTidyPause);
    assert.equal(getTitleLearningPauseReason({ engine: "ollama", newGroupBehavior: "prompt" }), promptPause);
    assert.equal(
      getTitleLearningPauseReason({ engine: "ollama", newGroupBehavior: "transient", existingBehavior: "transient" }),
      transientPause,
    );
    assert.equal(
      getTitleLearningPauseReason({ engine: "ollama", newGroupBehavior: "transient", existingBehavior: "always-add" }),
      null,
    );
    assert.equal(
      getTitleLearningPauseReason({ engine: "ollama", newGroupBehavior: "auto-add", existingBehavior: "always-add" }),
      null,
    );
  });

  it("getWandSummary matches all 12 canonical outcomes plus normalization, tlSuffix, and note semantics", () => {
    const autoTidyNote = "Note: Paused while Auto-Tidying all tabs. Your choice stays saved.";
    const promptNote = "Note: Paused in Zen edit dialog mode because no preview modal runs. Your choice stays saved.";
    const transientNote = "Note: Paused while sorting once without saving. Your choice stays saved.";
    const simpleSuffix = " It also proposes keyword rules from tab titles.";
    const complexSuffix = " It also proposes keyword rules from cached titles and page descriptions (zero network).";

    const offSentence =
      "Saved Group Rules sort matching tabs instantly. Unmatched tabs stay where they are and no AI runs.";
    const localAutoAdd =
      "Saved rules sort known tabs first. Built-in AI moves existing matches silently (saving their domains) and opens a preview when creating brand-new groups.";
    const ollamaIdentify =
      "Auto-Tidy skips saved rules. Ollama proposes fresh groups for all eligible tabs and opens a preview before rearranging; no rules are saved.";
    const ollamaFresh =
      "Auto-Tidy skips saved rules. Ollama immediately re-sorts all eligible tabs into fresh groups and dissolves empty ones; no rules are saved.";
    const ollamaPrompt =
      "Saved rules sort known tabs first. Ollama creates each new group and opens Zen's edit dialog; domain rules are not written silently.";
    const ollamaTransientBoth =
      "Saved rules sort known tabs first. Ollama groups unmatched tabs for this run only with no preview modal and no saved rule changes.";
    const ollamaTransientAlways =
      "Saved rules sort known tabs first. Ollama opens a preview to approve saving domains for existing matches; brand-new groups stay temporary.";
    const ollamaAutoTransient =
      "Saved rules sort known tabs first. Ollama moves existing matches once without saving domains and opens a preview to approve new groups.";
    const ollamaAutoAlways =
      "Saved rules sort known tabs first. Ollama organizes leftovers, then opens a preview so you can approve new groups and saved domain rules before anything changes.";

    // 1. off (and empty-string / falsy engine normalization)
    assert.deepEqual(getWandSummary({ engine: "off" }), { sentence: offSentence, note: null });
    assert.deepEqual(getWandSummary({ engine: "", titleLearning: TL_SIMPLE }), { sentence: offSentence, note: null });
    assert.deepEqual(getWandSummary({}), { sentence: offSentence, note: null });

    // 2-5. local modes (plus Local prompt coercion -> auto-add)
    assert.deepEqual(
      getWandSummary({ engine: "local", newGroupBehavior: "identify-only", titleLearning: TL_COMPLEX }),
      {
        sentence:
          "Auto-Tidy skips saved rules. Built-in AI proposes fresh groups for all eligible tabs and opens a preview before rearranging; no rules are saved.",
        note: null,
      },
    );
    assert.deepEqual(
      getWandSummary({ engine: "local", newGroupBehavior: "fresh-categories" }),
      {
        sentence:
          "Auto-Tidy skips saved rules. Built-in AI immediately re-sorts all eligible tabs into fresh groups and dissolves empty ones; no rules are saved.",
        note: null,
      },
    );
    assert.deepEqual(
      getWandSummary({ engine: "local", newGroupBehavior: "transient" }),
      {
        sentence:
          "Saved rules sort known tabs first. Built-in AI groups unmatched tabs for this run only and never modifies saved rules.",
        note: null,
      },
    );
    assert.deepEqual(getWandSummary({ engine: "local", newGroupBehavior: "auto-add" }), { sentence: localAutoAdd, note: null });
    assert.deepEqual(getWandSummary({ engine: "local", newGroupBehavior: "prompt" }), { sentence: localAutoAdd, note: null });

    // 6-9. ollama paused modes (note only when titleLearning is active)
    assert.deepEqual(
      getWandSummary({ engine: "ollama", newGroupBehavior: "identify-only", titleLearning: "off" }),
      { sentence: ollamaIdentify, note: null },
    );
    assert.deepEqual(
      getWandSummary({ engine: "ollama", newGroupBehavior: "identify-only", titleLearning: TL_SIMPLE }),
      { sentence: ollamaIdentify, note: autoTidyNote },
    );
    assert.deepEqual(
      getWandSummary({ engine: "ollama", newGroupBehavior: "fresh-categories", titleLearning: TL_COMPLEX }),
      { sentence: ollamaFresh, note: autoTidyNote },
    );
    assert.deepEqual(
      getWandSummary({ engine: "ollama", newGroupBehavior: "prompt", titleLearning: TL_SIMPLE }),
      { sentence: ollamaPrompt, note: promptNote },
    );
    assert.deepEqual(
      getWandSummary({
        engine: "ollama",
        newGroupBehavior: "transient",
        existingBehavior: "transient",
        titleLearning: TL_SIMPLE,
      }),
      { sentence: ollamaTransientBoth, note: transientNote },
    );

    // 10-12. ollama active modes with tlSuffix
    assert.deepEqual(
      getWandSummary({
        engine: "ollama",
        newGroupBehavior: "transient",
        existingBehavior: "always-add",
        titleLearning: TL_SIMPLE,
      }),
      { sentence: ollamaTransientAlways + simpleSuffix, note: null },
    );
    assert.deepEqual(
      getWandSummary({
        engine: "ollama",
        newGroupBehavior: "auto-add",
        existingBehavior: "transient",
        titleLearning: TL_COMPLEX,
      }),
      { sentence: ollamaAutoTransient + complexSuffix, note: null },
    );
    assert.deepEqual(
      getWandSummary({
        engine: "ollama",
        newGroupBehavior: "auto-add",
        existingBehavior: "always-add",
        titleLearning: "off",
      }),
      { sentence: ollamaAutoAlways, note: null },
    );
    assert.deepEqual(
      getWandSummary({
        engine: "ollama",
        newGroupBehavior: "auto-add",
        existingBehavior: "always-add",
        titleLearning: TL_SIMPLE,
      }),
      { sentence: ollamaAutoAlways + simpleSuffix, note: null },
    );
  });
});

describe("color-picker swatch dispatch and popover shell", () => {
  it("swatchBackground resolves Zen names, hex strings, and rejects invalid inputs", () => {
    assert.equal(swatchBackground("blue"), bgForName("blue"));
    assert.equal(swatchBackground("#123abc"), "#123abc");
    assert.equal(swatchBackground("invalid"), "");
    assert.equal(swatchBackground(""), "");
  });

  it("updateSwatchAppearance handles rule objects, stop arrays, empty state, and legacy string calls", () => {
    const sw = makeSwatch();

    updateSwatchAppearance(sw, { color: "blue", color2: "purple", color3: "cyan" }, "none");
    assert.equal(sw.classList.contains("zao-swatch-empty"), false);
    assert.equal(sw.style.background, bgForName("blue"));
    assert.equal(sw.title, "Color: blue");

    updateSwatchAppearance(sw, { color: "blue", color2: "purple", color3: "#123456" }, "radial");
    assert.equal(
      sw.style.background,
      `radial-gradient(circle at center, ${bgForName("blue")}, ${bgForName("purple")}, #123456)`,
    );
    assert.equal(sw.title, "Gradient: blue to purple to #123456");

    updateSwatchAppearance(sw, ["red", "green"], "left-right");
    assert.equal(
      sw.style.background,
      `linear-gradient(90deg, ${bgForName("red")}, ${bgForName("green")})`,
    );

    updateSwatchAppearance(sw, { color2: "purple" }, "none");
    assert.equal(sw.style.background, bgForName("purple"));

    updateSwatchAppearance(sw, {}, "left-right");
    assert.equal(sw.classList.contains("zao-swatch-empty"), true);
    assert.equal(sw.style.background, "");

    // Legacy string dispatch defaults to left-right when style is omitted.
    updateSwatchAppearance(sw, "#111111", "#222222");
    assert.equal(sw.style.background, "linear-gradient(90deg, #111111, #222222)");
    assert.equal(sw.title, "Gradient: #111111 to #222222");

    updateSwatchAppearance(sw, "#111111", "#222222", "none");
    assert.equal(sw.style.background, "#111111");
    assert.equal(sw.title, "Color: #111111");
  });

  it("openPopoverShell mounts buildTop above presets and invokes buildFields onRefresh via refreshFields", (t) => {
    installPopoverDom(t);
    const swatch = makePopoverElement("button");
    let topCtx = null;
    let refreshCount = 0;
    let selectedName = "blue";

    const shell = openPopoverShell(swatch, {
      className: "zao-rule-popover",
      getPresetValue: (preset) => preset.name,
      getPresetBackground: (preset) => bgForName(preset.name),
      isPresetActive: (value, selected = selectedName) => value === selected,
      onSelectPreset: (_preset, value) => {
        selectedName = value;
      },
      buildTop: (ctx) => {
        topCtx = ctx;
        const bar = makePopoverElement("div");
        bar.className = "grad-preview-bar";
        ctx.container.appendChild(bar);
      },
      buildFields: () => {
        const el = makePopoverElement("div");
        el.className = "hex-row";
        return {
          el,
          onRefresh: () => {
            refreshCount++;
          },
        };
      },
    });
    assert.equal(shell.pop.classList.contains("zao-color-popover"), true);
    assert.equal(shell.pop.classList.contains("zao-rule-popover"), true);
    assert.deepEqual(
      shell.pop.children.map((child) => child.className),
      ["zao-pop-top", "zao-presets", "hex-row"],
    );
    assert.ok(topCtx?.container);
    assert.equal(topCtx.container.children[0].className, "grad-preview-bar");

    topCtx.refreshFields();
    assert.equal(refreshCount, 1);

    const purpleDot = shell.presets.children.find((dot) => dot.dataset.zaoColor === "purple");
    assert.ok(purpleDot);
    purpleDot.dispatchEvent({ type: "click", preventDefault() {}, stopPropagation() {} });
    assert.equal(selectedName, "purple");
    assert.equal(purpleDot.classList.contains("zao-preset-active"), true);
    assert.equal(purpleDot.getAttribute("aria-pressed"), "true");
    shell.close();

    // Legacy plain-DOM buildFields return still works cleanly.
    const legacyShell = openPopoverShell(swatch, {
      getPresetValue: (preset) => preset.hex,
      getPresetBackground: (preset) => preset.hex,
      isPresetActive: () => false,
      onSelectPreset: () => {},
      buildFields: () => {
        const el = makePopoverElement("div");
        el.className = "legacy-fields";
        return el;
      },
    });
    assert.deepEqual(
      legacyShell.pop.children.map((child) => child.className),
      ["zao-presets", "legacy-fields"],
    );
    legacyShell.refreshFields();
    legacyShell.close();
  });
});
