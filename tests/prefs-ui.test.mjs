import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { CONFIG } from "../modules/config.mjs";
import { getAIEngine } from "../modules/rules.mjs";
import {
  DEFAULT_AI_NEW_GROUP_BEHAVIOR,
  getAIEngineFieldVisibility,
  applyAIEngineFieldVisibility,
  getAllowedNewGroupOptions,
  getEffectiveNewGroupBehavior,
} from "../modules/ai-engine-fields.mjs";
import { updateConditionalFields } from "../modules/prefs-ui.mjs";
import { createMockPrefs, installMockServices, PREF_CHANGED_TOPIC } from "./helpers/mock-prefs.mjs";

const makeClassList = () => {
  const classes = new Set();
  return {
    add(name) {
      classes.add(name);
    },
    remove(name) {
      classes.delete(name);
    },
    contains(name) {
      return classes.has(name);
    },
    toggle(name, force) {
      const shouldHave = force === undefined ? !classes.has(name) : Boolean(force);
      if (shouldHave) classes.add(name);
      else classes.delete(name);
      return shouldHave;
    },
  };
};

const makeAttrs = () => {
  const attrs = new Map();
  return {
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    hasAttribute(name) {
      return attrs.has(name);
    },
  };
};

const makeFakeDropdown = (initialValue, options) => {
  const styles = new Map();
  const button = {
    ...makeAttrs(),
    textContent: "",
    title: "",
    dataset: { value: initialValue },
  };
  const items = options.map(([value, label]) => ({
    ...makeAttrs(),
    classList: makeClassList(),
    dataset: { value, fullLabel: label },
    textContent: label,
    disabled: false,
  }));
  const wrap = {
    style: {
      setProperty(name, value) {
        styles.set(name, String(value));
      },
      getPropertyValue(name) {
        return styles.get(name) || "";
      },
    },
    querySelector(selector) {
      if (selector === ".zao-custom-dropdown-button") return button;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === ".zao-custom-dropdown-item") return items;
      if (selector === ".zao-custom-dropdown-item:not(.zao-option-hidden)") {
        return items.filter((item) => !item.classList.contains("zao-option-hidden"));
      }
      return [];
    },
  };
  return { wrap, button, items, styles };
};

const makeFakeSelect = (initialValue, optionValues) => {
  const options = optionValues.map((value) => ({
    ...makeAttrs(),
    value,
    hidden: false,
    disabled: false,
  }));
  const select = { value: initialValue };
  return { select, options };
};

const makeFakeRow = ({ dropdown = null, nativeSelect = null } = {}) => ({
  classList: makeClassList(),
  querySelector(selector) {
    if (selector === ".zao-custom-dropdown") return dropdown?.wrap || null;
    return null;
  },
  querySelectorAll(selector) {
    if (selector === "option, menuitem") return nativeSelect?.options || [];
    if (selector === "select, menulist") return nativeSelect ? [nativeSelect.select] : [];
    return [];
  },
});

const installStubCSS = (t) => {
  const hadCSS = Object.prototype.hasOwnProperty.call(globalThis, "CSS");
  const prevCSS = globalThis.CSS;
  globalThis.CSS = { escape: (s) => s };
  t.after(() => {
    if (hadCSS) globalThis.CSS = prevCSS;
    else delete globalThis.CSS;
  });
};

const makeFakeDialog = (rowsByPref) => {
  const byId = new Map();
  for (const [prefName, row] of Object.entries(rowsByPref)) {
    byId.set(prefName.replace(/\./g, "-"), row);
  }
  return {
    querySelector(selector) {
      if (selector.startsWith("#")) {
        return byId.get(selector.slice(1)) || null;
      }
      return null;
    },
  };
};

const CONDITIONAL_ROW_KEYS = [
  "titleLearning",
  "existingBehavior",
  "newGroupBehavior",
  "ollamaHost",
  "ollamaModel",
  "ollamaWarmup",
  "localBatchSize",
];

const EXPECT_VISIBLE = {
  off: [],
  local: ["newGroupBehavior", "localBatchSize"],
  ollama: [
    "titleLearning",
    "existingBehavior",
    "newGroupBehavior",
    "ollamaHost",
    "ollamaModel",
    "ollamaWarmup",
  ],
};

const assertVisibilityState = (rows, engine) => {
  const expected = new Set(EXPECT_VISIBLE[engine] || []);
  for (const key of CONDITIONAL_ROW_KEYS) {
    const isHidden = rows[key].classList.contains("zao-pref-hidden");
    assert.equal(
      isHidden,
      !expected.has(key),
      `engine=${engine}: row ${key} hidden should be ${!expected.has(key)}`,
    );
  }
};

describe("ai-engine-fields visibility matrix", () => {
  it("tracks off -> local -> ollama -> local -> off and unknown engines", () => {
    const rows = Object.fromEntries(
      CONDITIONAL_ROW_KEYS.map((key) => [key, { classList: makeClassList() }]),
    );

    for (const engine of ["off", "local", "ollama", "local", "off"]) {
      const vis = applyAIEngineFieldVisibility(rows, engine);
      assert.deepEqual(vis, getAIEngineFieldVisibility(engine));
      assertVisibilityState(rows, engine);
    }

    assert.equal(getAIEngineFieldVisibility("local").localBatchSize, true);
    assert.equal(getAIEngineFieldVisibility("ollama").localBatchSize, false);
    assert.equal(getAIEngineFieldVisibility("off").localBatchSize, false);

    applyAIEngineFieldVisibility(rows, "mystery-engine");
    assertVisibilityState(rows, "mystery-engine");
  });

  it("skips missing or null rows safely in applyAIEngineFieldVisibility", () => {
    const localBatchSize = { classList: makeClassList() };
    const vis = applyAIEngineFieldVisibility(
      { localBatchSize, titleLearning: null },
      "local",
    );
    assert.equal(vis.localBatchSize, true);
    assert.equal(localBatchSize.classList.contains("zao-pref-hidden"), false);
  });
});

describe("ai-engine-fields new-group behavior helpers", () => {
  it("returns allowed sets for valid engines and null for unknown/prototype keys", () => {
    assert.deepEqual(
      [...getAllowedNewGroupOptions("local")],
      [DEFAULT_AI_NEW_GROUP_BEHAVIOR, "transient", "fresh-categories"],
    );
    assert.deepEqual(
      [...getAllowedNewGroupOptions("ollama")],
      [
        DEFAULT_AI_NEW_GROUP_BEHAVIOR,
        "transient",
        "prompt",
        "fresh-categories",
        "identify-only",
      ],
    );
    for (const bad of ["off", "", null, undefined, "toString", "constructor", "__proto__"]) {
      assert.equal(getAllowedNewGroupOptions(bad), null, `expected null for ${String(bad)}`);
    }
  });

  it("coerces Ollama-only choices under local and preserves valid choices under ollama/off", () => {
    assert.equal(getEffectiveNewGroupBehavior("local", "prompt"), DEFAULT_AI_NEW_GROUP_BEHAVIOR);
    assert.equal(
      getEffectiveNewGroupBehavior("local", "identify-only"),
      DEFAULT_AI_NEW_GROUP_BEHAVIOR,
    );
    assert.equal(getEffectiveNewGroupBehavior("local", "transient"), "transient");
    assert.equal(getEffectiveNewGroupBehavior("local", "fresh-categories"), "fresh-categories");

    assert.equal(getEffectiveNewGroupBehavior("ollama", "prompt"), "prompt");
    assert.equal(getEffectiveNewGroupBehavior("ollama", "identify-only"), "identify-only");
    assert.equal(getEffectiveNewGroupBehavior("off", "prompt"), "prompt");
    assert.equal(getEffectiveNewGroupBehavior("off", "identify-only"), "identify-only");

    for (const emptyOrBad of ["", "   ", null, undefined, "bogus-mode", 42]) {
      assert.equal(
        getEffectiveNewGroupBehavior("ollama", emptyOrBad),
        DEFAULT_AI_NEW_GROUP_BEHAVIOR,
      );
    }
    assert.equal(getEffectiveNewGroupBehavior("ollama", "  prompt  "), "prompt");
  });
});

describe("mock-prefs observer semantics", () => {
  it("suppresses duplicate writes, notifies prefix observers, and supports all pref types", () => {
    const prefs = createMockPrefs({
      [CONFIG.AI_ENGINE_PREF]: "off",
      "test.nonNumericInt": "not-a-number",
    });
    const events = [];
    const rootObs = { observe: (_s, topic, key) => events.push(["root", topic, key]) };
    const branchObs = { observe: (_s, topic, key) => events.push(["branch", topic, key]) };
    const otherObs = { observe: (_s, topic, key) => events.push(["other", topic, key]) };

    prefs.addObserver("", rootObs);
    prefs.addObserver("extensions.zen-auto-organize.", branchObs);
    prefs.addObserver("unrelated.", otherObs);

    assert.equal(prefs.prefHasUserValue(CONFIG.AI_ENGINE_PREF), true);
    assert.equal(prefs.prefHasUserValue("extensions.zen-auto-organize.never-set"), false);

    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "off");
    assert.equal(events.length, 0);

    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "local");
    assert.deepEqual(events, [
      ["root", PREF_CHANGED_TOPIC, CONFIG.AI_ENGINE_PREF],
      ["branch", PREF_CHANGED_TOPIC, CONFIG.AI_ENGINE_PREF],
    ]);

    events.length = 0;
    prefs.clearUserPref("extensions.zen-auto-organize.never-set");
    assert.equal(events.length, 0);

    prefs.clearUserPref(CONFIG.AI_ENGINE_PREF);
    assert.equal(prefs.prefHasUserValue(CONFIG.AI_ENGINE_PREF), false);
    assert.deepEqual(events, [
      ["root", PREF_CHANGED_TOPIC, CONFIG.AI_ENGINE_PREF],
      ["branch", PREF_CHANGED_TOPIC, CONFIG.AI_ENGINE_PREF],
    ]);

    events.length = 0;
    prefs.clearUserPref(CONFIG.AI_ENGINE_PREF);
    assert.equal(events.length, 0);

    events.length = 0;
    prefs.removeObserver("extensions.zen-auto-organize.", branchObs);
    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "ollama");
    assert.deepEqual(events, [
      ["root", PREF_CHANGED_TOPIC, CONFIG.AI_ENGINE_PREF],
    ]);

    assert.equal(prefs.getBoolPref("test.flag", true), true);
    prefs.setBoolPref("test.flag", false);
    assert.equal(prefs.prefHasUserValue("test.flag"), true);
    assert.equal(prefs.getBoolPref("test.flag", true), false);
    events.length = 0;
    prefs.setBoolPref("test.flag", false);
    assert.equal(events.length, 0);
    prefs.setBoolPref("test.flag", true);
    assert.equal(prefs.getBoolPref("test.flag", false), true);
    assert.equal(events.length, 1);

    assert.equal(prefs.getIntPref("test.unsetInt", 7), 7);
    assert.equal(prefs.getIntPref("test.nonNumericInt", 42), 42);
    prefs.setIntPref("test.count", 12.9);
    assert.equal(prefs.getIntPref("test.count", 0), 12);
    assert.equal(prefs.prefHasUserValue("test.count"), true);
    events.length = 0;
    prefs.setIntPref("test.count", 12);
    assert.equal(events.length, 0);

    assert.throws(() => prefs.setIntPref("bad.int", Number.NaN), TypeError);
    assert.throws(() => prefs.setIntPref("bad.int", Infinity), TypeError);
  });
});

describe("updateConditionalFields regression", () => {
  it("uses getAIEngine() synchronously even when button dataset is stale and preserves stored prefs", (t) => {
    installStubCSS(t);
    const { prefs, restore } = installMockServices({
      [CONFIG.AI_ENGINE_PREF]: "off",
      [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "prompt",
    });
    t.after(restore);

    const engineDropdown = makeFakeDropdown("off", [
      ["off", "None"],
      ["local", "Local -- Built-in model"],
      ["ollama", "Ollama -- External model"],
    ]);
    const newGroupOptions = [
      [DEFAULT_AI_NEW_GROUP_BEHAVIOR, "Preview + Save Rule"],
      ["transient", "Group Once"],
      ["prompt", "Zen Edit Prompt"],
      ["fresh-categories", "Fresh Rebuild"],
      ["identify-only", "Preview Only"],
    ];
    const newGroupDropdown = makeFakeDropdown("prompt", newGroupOptions);
    const newGroupSelect = makeFakeSelect(
      "prompt",
      newGroupOptions.map(([v]) => v),
    );

    const rows = {
      titleLearning: makeFakeRow(),
      existingBehavior: makeFakeRow(),
      newGroupBehavior: makeFakeRow({
        dropdown: newGroupDropdown,
        nativeSelect: newGroupSelect,
      }),
      ollamaHost: makeFakeRow(),
      ollamaModel: makeFakeRow(),
      ollamaWarmup: makeFakeRow(),
      localBatchSize: makeFakeRow(),
    };
    const dialog = makeFakeDialog({
      [CONFIG.AI_ENGINE_PREF]: makeFakeRow({ dropdown: engineDropdown }),
      [CONFIG.AI_TITLE_LEARNING_PREF]: rows.titleLearning,
      [CONFIG.AI_EXISTING_BEHAVIOR_PREF]: rows.existingBehavior,
      [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: rows.newGroupBehavior,
      [CONFIG.AI_OLLAMA_HOST_PREF]: rows.ollamaHost,
      [CONFIG.AI_OLLAMA_MODEL_PREF]: rows.ollamaModel,
      [CONFIG.AI_OLLAMA_WARMUP_PREF]: rows.ollamaWarmup,
      [CONFIG.AI_LOCAL_BATCH_SIZE_PREF]: rows.localBatchSize,
    });

    const assertNewGroupState = (engine, displayed, stored) => {
      assert.equal(getAIEngine(), engine);
      assert.equal(engineDropdown.button.dataset.value, engine);
      assertVisibilityState(rows, engine);
      assert.equal(newGroupDropdown.button.dataset.value, displayed);
      assert.equal(newGroupSelect.select.value, displayed);
      assert.equal(prefs.getStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, ""), stored);

      const expectedLabel = newGroupOptions.find(([value]) => value === displayed)?.[1] || "";
      assert.ok(
        newGroupDropdown.button.textContent.length > 0,
        `engine=${engine}: button textContent should be non-empty`,
      );
      assert.equal(newGroupDropdown.button.textContent, expectedLabel);

      // dupe:allow ARIA attribute name under test
      const ARIA_HIDDEN = "aria-hidden";
      const ollamaOnly = new Set(["prompt", "identify-only"]);
      const expectedSelected = [];
      for (const item of newGroupDropdown.items) {
        const value = item.dataset.value;
        const shouldHide = engine === "local" && ollamaOnly.has(value);
        assert.equal(
          item.classList.contains("zao-option-hidden"),
          shouldHide,
          `engine=${engine}: item ${value} zao-option-hidden should be ${shouldHide}`,
        );
        assert.equal(item.disabled, shouldHide, `engine=${engine}: item ${value} disabled`);
        assert.equal(
          item.getAttribute(ARIA_HIDDEN),
          shouldHide ? "true" : "false",
          `engine=${engine}: item ${value} ${ARIA_HIDDEN}`,
        );

        const shouldSelect = value === displayed;
        assert.equal(
          item.classList.contains("zao-selected"),
          shouldSelect,
          `engine=${engine}: item ${value} zao-selected`,
        );
        assert.equal(
          item.getAttribute("aria-selected"),
          shouldSelect ? "true" : "false",
          `engine=${engine}: item ${value} aria-selected`,
        );
        if (shouldSelect) expectedSelected.push(value);
      }
      assert.deepEqual(expectedSelected, [displayed]);

      const expectedCount = newGroupOptions.length;
      assert.equal(newGroupSelect.options.length, expectedCount);
      assert.equal(newGroupDropdown.items.length, expectedCount);
      for (const option of newGroupSelect.options) {
        const shouldHide = engine === "local" && ollamaOnly.has(option.value);
        assert.equal(option.hidden, shouldHide, `engine=${engine}: option ${option.value} hidden`);
        assert.equal(
          option.disabled,
          shouldHide,
          `engine=${engine}: option ${option.value} disabled`,
        );
        assert.equal(
          option.getAttribute(ARIA_HIDDEN),
          shouldHide ? "true" : "false",
          `engine=${engine}: option ${option.value} ${ARIA_HIDDEN}`,
        );
      }
    };

    let observerCalls = 0;
    let verifiedInsideObserver = false;
    const observer = {
      observe(_subject, topic, data) {
        if (topic !== PREF_CHANGED_TOPIC || data !== CONFIG.AI_ENGINE_PREF) return;
        observerCalls++;
        updateConditionalFields(dialog);
        if (observerCalls === 1) {
          assertNewGroupState("local", DEFAULT_AI_NEW_GROUP_BEHAVIOR, "prompt");
          verifiedInsideObserver = true;
        }
      },
    };
    prefs.addObserver(CONFIG.AI_ENGINE_PREF, observer);
    t.after(() => prefs.removeObserver(CONFIG.AI_ENGINE_PREF, observer));

    // Confirm button starts stale at "off" right before switching to "local".
    assert.equal(engineDropdown.button.dataset.value, "off");
    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "local");
    assert.equal(verifiedInsideObserver, true);

    // local -> ollama restores "prompt" in both custom dropdown and native select.
    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "ollama");
    assertNewGroupState("ollama", "prompt", "prompt");

    // Repeat ollama -> local -> ollama with "identify-only".
    prefs.setStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, "identify-only");
    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "local");
    assertNewGroupState("local", DEFAULT_AI_NEW_GROUP_BEHAVIOR, "identify-only");

    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "ollama");
    assertNewGroupState("ollama", "identify-only", "identify-only");

    // Transition to "off" hides all conditional rows while preserving stored pref.
    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "off");
    assert.equal(getAIEngine(), "off");
    assertVisibilityState(rows, "off");
    assert.equal(
      prefs.getStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, ""),
      "identify-only",
    );
  });
});
