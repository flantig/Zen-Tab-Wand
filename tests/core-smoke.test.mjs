import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { CONFIG } from "../modules/config.mjs";
import { DEFAULT_AI_NEW_GROUP_BEHAVIOR } from "../modules/ai-engine-fields.mjs";
import {
  matchesDomain,
  matchesTitle,
  getOrderedMatches,
  isPillActiveForMode,
  scoreTabForPills,
  scoreTabForRule,
  sortTabsForRule,
  partitionGroupsForRules,
  sortGroupsForRules,
} from "../modules/ordering.mjs";
import {
  sanitizeRules,
  validateRules,
  getAIEngine,
  getAINewGroupBehavior,
  getAIExistingBehavior,
  getLocalAIBatchSize,
  getOllamaSharedNamesLimit,
} from "../modules/rules.mjs";
import { installMockServices } from "./helpers/mock-prefs.mjs";

describe("ordering.mjs", () => {
  it("matchesDomain handles exact, subdomain, suffix traps, wildcards, and empty inputs", () => {
    assert.equal(matchesDomain("github.com", "github.com"), true);
    assert.equal(matchesDomain("docs.github.com", "github.com"), true);
    assert.equal(matchesDomain("mygithub.com", "github.com"), false);
    assert.equal(matchesDomain("sub.example.com", "*.example.com"), true);
    assert.equal(matchesDomain("example.com", "*.example.com"), false);
    assert.equal(matchesDomain("", "example.com"), false);
    assert.equal(matchesDomain("example.com", ""), false);
    assert.equal(matchesDomain(null, "example.com"), false);
    assert.equal(matchesDomain("example.com", null), false);
  });

  it("matchesTitle performs case-insensitive substring matching", () => {
    assert.equal(matchesTitle("Zen Browser Docs", "browser"), true);
    assert.equal(matchesTitle("zen browser docs", "DOCS"), true);
    assert.equal(matchesTitle("Zen Browser", "firefox"), false);
    assert.equal(matchesTitle("", "docs"), false);
    assert.equal(matchesTitle("docs", null), false);
  });

  it("getOrderedMatches handles legacy rules, interleaving, stale drops, duplicates, tails, and invalid entries", () => {
    const legacy = getOrderedMatches({
      domains: ["a.com", "b.com"],
      titleTerms: ["news"],
    });
    assert.deepEqual(legacy, [
      { type: "domain", value: "a.com" },
      { type: "domain", value: "b.com" },
      { type: "title", value: "news" },
    ]);

    const ordered = getOrderedMatches({
      domains: ["a.com", "a.com", "tail.com"],
      titleTerms: ["alpha", "tail-title"],
      matchOrder: [
        null,
        { type: "other", value: "x" },
        { type: "title", value: "alpha" },
        { type: "domain", value: "stale.com" },
        { type: "domain", value: "a.com" },
        { type: "domain", value: "a.com" },
        { type: "domain", value: "a.com" },
      ],
    });
    assert.deepEqual(ordered, [
      { type: "title", value: "alpha" },
      { type: "domain", value: "a.com" },
      { type: "domain", value: "a.com" },
      { type: "domain", value: "tail.com" },
      { type: "title", value: "tail-title" },
    ]);
  });

  it("scores tabs across match modes with first-match-wins semantics", () => {
    // dupe:allow match-mode contract strings under test
    const URL_ONLY = "url-only";
    // dupe:allow match-mode contract strings under test
    const TITLE_ONLY = "title-only";
    // dupe:allow match-mode contract strings under test
    const URL_THEN_TITLE = "url-then-title";
    // dupe:allow match-mode contract strings under test
    const TITLE_THEN_URL = "title-then-url";

    assert.equal(isPillActiveForMode("domain", URL_ONLY), true);
    assert.equal(isPillActiveForMode("title", URL_ONLY), false);
    assert.equal(isPillActiveForMode("domain", TITLE_ONLY), false);
    assert.equal(isPillActiveForMode("title", TITLE_ONLY), true);
    assert.equal(isPillActiveForMode("title", URL_THEN_TITLE), true);
    assert.equal(isPillActiveForMode("domain", TITLE_THEN_URL), true);

    const rule = {
      domains: ["a.com"],
      titleTerms: ["first"],
      matchOrder: [
        { type: "title", value: "first" },
        { type: "domain", value: "a.com" },
      ],
    };
    const both = { hostname: "a.com", title: "First Page" };
    assert.equal(scoreTabForRule(both, rule, URL_THEN_TITLE), 0);
    assert.equal(scoreTabForRule(both, rule, TITLE_THEN_URL), 0);
    assert.equal(scoreTabForRule(both, rule, URL_ONLY), 1);
    assert.equal(scoreTabForRule(both, rule, TITLE_ONLY), 0);

    assert.equal(scoreTabForPills(null, []), Infinity);
    assert.equal(scoreTabForPills(both, null), Infinity);
  });

  it("sortTabsForRule handles edge cases, arrays of rules, split views, and stability", () => {
    assert.deepEqual(sortTabsForRule("not-array", {}), []);
    assert.deepEqual(sortTabsForRule([{ id: 1 }], {}), [{ id: 1 }]);

    const rules = [
      { name: "Dev", domains: ["docs.dev"] },
      { name: "Dev", domains: ["code.dev"] },
    ];
    const items = [
      { id: "unmatched-1", tabs: [{ hostname: "nope.test", title: "" }] },
      { id: "tie-1", tabs: [{ hostname: "code.dev", title: "" }] },
      { id: "unmatched-2", tabs: [{ hostname: "also-nope.test", title: "" }] },
      {
        id: "split-hit",
        tabs: [
          { hostname: "nope.test", title: "" },
          { hostname: "docs.dev", title: "" },
        ],
      },
      { id: "tie-2", tabs: [{ hostname: "code.dev", title: "" }] },
    ];
    const sorted = sortTabsForRule(items, rules, {
      getTabInfo: (item) => item.tabs,
    });
    assert.deepEqual(
      sorted.map((x) => x.id),
      ["split-hit", "tie-1", "tie-2", "unmatched-1", "unmatched-2"],
    );
  });

  it("partitionGroupsForRules and sortGroupsForRules handle duplicates, unknowns, ties, and nullish input", () => {
    const groups = [
      { id: "g-unknown-1", label: "Misc" },
      { id: "g-b-1", label: "B" },
      { id: "g-empty", label: "" },
      { id: "g-a-1", label: "A" },
      { id: "g-a-2", label: "A" },
      { id: "g-b-2", label: "B" },
    ];
    const rules = [{ name: "A" }, { name: "B" }, { name: "A" }];
    const part = partitionGroupsForRules(groups, rules);
    assert.deepEqual(
      part.orderedRuleGroups.map((g) => g.id),
      ["g-a-1", "g-a-2", "g-b-1", "g-b-2"],
    );
    assert.deepEqual(
      part.nonRuleGroups.map((g) => g.id),
      ["g-unknown-1", "g-empty"],
    );
    assert.deepEqual(
      sortGroupsForRules(groups, rules).map((g) => g.id),
      ["g-a-1", "g-a-2", "g-b-1", "g-b-2", "g-unknown-1", "g-empty"],
    );
    assert.deepEqual(partitionGroupsForRules(null, undefined), {
      orderedRuleGroups: [],
      nonRuleGroups: [],
      orderedAll: [],
    });
  });
});

describe("rules.mjs", () => {
  it("sanitizeRules cleans strings, validates colors, truncates icons, dedupes matchOrder, and filters incomplete", () => {
    assert.deepEqual(sanitizeRules("bad"), []);

    const longCustom = `custom:${"x".repeat(200)}`;
    const longEmoji = "12345678901234567890";
    const raw = [
      { name: "  ", domains: ["orphan.com"] },
      {
        name: "  Dev  ",
        domains: [" github.com ", ""],
        titleTerms: [" PR "],
        color: "blue",
        color2: "not-a-color",
        icon: longCustom,
        matchOrder: [
          { type: "domain", value: "github.com" },
          { type: "domain", value: "github.com" },
          { type: "domain", value: "removed.com" },
          { type: "title", value: "PR" },
        ],
      },
      {
        name: "Art",
        domains: [],
        titleTerms: ["design"],
        color: "#abc",
        color2: "#123456",
        icon: longEmoji,
      },
    ];

    const filtered = sanitizeRules(raw);
    assert.equal(filtered.length, 2);
    assert.equal(filtered[0].name, "Dev");
    assert.deepEqual(filtered[0].domains, ["github.com"]);
    assert.deepEqual(filtered[0].titleTerms, ["PR"]);
    assert.equal(filtered[0].color, "blue");
    assert.equal("color2" in filtered[0], false);
    assert.equal(filtered[0].icon.length, 128);
    assert.deepEqual(filtered[0].matchOrder, [
      { type: "domain", value: "github.com" },
      { type: "title", value: "PR" },
    ]);
    assert.equal(filtered[1].color, "#abc");
    assert.equal(filtered[1].color2, "#123456");
    assert.equal(filtered[1].icon.length, 12);

    const kept = sanitizeRules(raw, { keepIncomplete: true });
    assert.equal(kept.length, 3);
  });

  it("validateRules accepts valid payloads, rejects invalid shapes, and strips empty rules", () => {
    const valid = validateRules({
      rules: [
        { name: "Dev", domains: ["github.com"] },
        { name: "Empty", domains: [] },
      ],
    });
    assert.deepEqual(valid, [{ name: "Dev", domains: ["github.com"], titleTerms: [] }]);

    assert.throws(() => validateRules(null), /top-level 'rules' array/);
    assert.throws(() => validateRules({ rules: "nope" }), /top-level 'rules' array/);
    assert.throws(() => validateRules({ rules: [{ name: "  ", domains: ["a.com"] }] }), /missing or empty 'name'/);
    assert.throws(() => validateRules({ rules: [{ name: "A", domains: [123] }] }), /'domains' must be a string array/);
    assert.throws(() => validateRules({ rules: [{ name: "A", titleTerms: [true] }] }), /'titleTerms' must be a string array/);
    assert.throws(() => validateRules({ rules: [{ name: "A" }] }), /needs 'domains' or 'titleTerms'/);
  });

  it("getAIEngine normalizes known and unknown values", (t) => {
    const { prefs, restore } = installMockServices();
    t.after(restore);

    assert.equal(getAIEngine(), "off");
    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "local");
    assert.equal(getAIEngine(), "local");
    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "ollama");
    assert.equal(getAIEngine(), "ollama");
    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "");
    assert.equal(getAIEngine(), "off");
    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "unknown");
    assert.equal(getAIEngine(), "off");
  });

  it("getAINewGroupBehavior coerces Ollama-only values on read without mutating prefs", (t) => {
    const { prefs, restore } = installMockServices({
      [CONFIG.AI_ENGINE_PREF]: "ollama",
      [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "prompt",
    });
    t.after(restore);

    assert.equal(getAINewGroupBehavior(), "prompt");

    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "local");
    assert.equal(getAINewGroupBehavior(), DEFAULT_AI_NEW_GROUP_BEHAVIOR);
    assert.equal(prefs.getStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, ""), "prompt");

    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "ollama");
    assert.equal(getAINewGroupBehavior(), "prompt");

    prefs.setStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, "identify-only");
    assert.equal(getAINewGroupBehavior(), "identify-only");
    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "local");
    assert.equal(getAINewGroupBehavior(), "identify-only");
    assert.equal(
      prefs.getStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, ""),
      "identify-only",
    );
    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "ollama");
    assert.equal(getAINewGroupBehavior(), "identify-only");

    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "local");
    prefs.setStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, "transient");
    assert.equal(getAINewGroupBehavior(), "transient");
    prefs.setStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, "fresh-categories");
    assert.equal(getAINewGroupBehavior(), "fresh-categories");

    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "off");
    prefs.setStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, "prompt");
    assert.equal(getAINewGroupBehavior(), "prompt");
  });

  it("getAIExistingBehavior derives Local behavior from coerced new-group behavior", (t) => {
    const { prefs, restore } = installMockServices({
      [CONFIG.AI_ENGINE_PREF]: "local",
      [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "prompt",
      [CONFIG.AI_EXISTING_BEHAVIOR_PREF]: "transient",
    });
    t.after(restore);

    // dupe:allow existing-behavior contract string under test
    const ALWAYS_ADD = "always-add";
    assert.equal(getAIExistingBehavior(), ALWAYS_ADD);

    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "ollama");
    assert.equal(getAIExistingBehavior(), "transient");

    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "local");
    assert.equal(getAIExistingBehavior(), ALWAYS_ADD);

    prefs.setStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, "transient");
    assert.equal(getAIExistingBehavior(), "transient");
  });

  it("getLocalAIBatchSize parses, clamps, and defaults invalid values", (t) => {
    const { prefs, restore } = installMockServices();
    t.after(restore);

    prefs.setStringPref(CONFIG.AI_LOCAL_BATCH_SIZE_PREF, "45");
    assert.equal(getLocalAIBatchSize(), 45);
    prefs.setStringPref(CONFIG.AI_LOCAL_BATCH_SIZE_PREF, "500");
    assert.equal(getLocalAIBatchSize(), 200);
    prefs.setStringPref(CONFIG.AI_LOCAL_BATCH_SIZE_PREF, "0");
    assert.equal(getLocalAIBatchSize(), 30);
    prefs.setStringPref(CONFIG.AI_LOCAL_BATCH_SIZE_PREF, "abc");
    assert.equal(getLocalAIBatchSize(), 30);
  });

  it("getOllamaSharedNamesLimit defaults to 60 and stays within 10 to 500", (t) => {
    const { prefs, restore } = installMockServices();
    t.after(restore);

    assert.equal(getOllamaSharedNamesLimit(), 60);
    for (const [raw, want] of [["80", 80], ["3", 10], ["9999", 500], ["0", 60], ["abc", 60]]) {
      prefs.setStringPref(CONFIG.AI_OLLAMA_SHARED_NAMES_LIMIT_PREF, raw);
      assert.equal(getOllamaSharedNamesLimit(), want, raw);
    }
  });
});
