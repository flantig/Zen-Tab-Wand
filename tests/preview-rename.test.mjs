import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { CONFIG } from "../modules/config.mjs";
import { BRAINSTORM_REVIEW_POLICY } from "../modules/ai-engine-fields.mjs";
import { applyPass2 } from "../modules/ai.mjs";
import { readRulesPref } from "../modules/rules.mjs";
import { showPreviewModal } from "../modules/preview-modal.mjs";
import { buildFilteredPlan, createPlanState, renameNewGroup, savedHosts } from "../modules/preview-plan.mjs";
import { createFakeZenEnv } from "./helpers/fake-gbrowser.mjs";
import { installMockServices } from "./helpers/mock-prefs.mjs";

const info = (hostname, id = hostname) => ({ tabId: id, hostname, url: `https://${hostname}/` });
const plan = () => createPlanState({
  newGroups: [
    { name: "Reading", tabs: [info("a.test"), info("b.test")] },
    { name: "Travel", tabs: [info("c.test")] },
  ],
  assignedToExisting: [{ tabInfo: info("d.test"), groupName: "Dev" }],
  rulePatches: [{ groupName: "Reading", titleTerms: [{ term: "rss" }] }],
});

describe("renameNewGroup", () => {
  it("refuses a new name outside the model bounds but still joins an existing long one", () => {
    const state = plan();
    const long = "x".repeat(49);
    for (const value of [long, "Bad\u0007name", "none", "Skipped"]) {
      assert.equal(renameNewGroup(state, state.newGroups[0], value), null);
    }
    assert.equal(state.newGroups[0].name, "Reading");
    assert.equal(renameNewGroup(state, state.newGroups[0], long.toUpperCase(), [long]).kind, "moved");
    assert.equal(state.existingGroups.at(-1).name, long);
  });

  it("keeps the old name for empty or unchanged input", () => {
    const state = plan();
    for (const value of ["", "   ", "Reading"]) {
      assert.equal(renameNewGroup(state, state.newGroups[0], value), null);
    }
    assert.equal(state.newGroups[0].name, "Reading");
  });

  it("renames in place and carries title proposals along", () => {
    const state = plan();
    assert.equal(renameNewGroup(state, state.newGroups[0], " News ").kind, "renamed");
    const out = buildFilteredPlan(state);
    assert.deepEqual(out.newGroups.map((g) => g.name), ["News", "Travel"]);
    assert.deepEqual(out.rulePatches.map((p) => p.groupName), ["News"]);
  });

  it("merges onto another new group ignoring case, keeping tab flags and save marks", () => {
    const state = plan();
    const [reading, travel] = state.newGroups;
    reading.tabs[1].kept = false;
    savedHosts(reading).add("a.test");
    savedHosts(travel).add("c.test");
    assert.equal(renameNewGroup(state, reading, "TRAVEL").kind, "merged");
    assert.deepEqual(state.newGroups, [travel]);
    assert.deepEqual([...travel.saveHosts].sort(), ["a.test", "c.test"]);
    const out = buildFilteredPlan(state);
    assert.deepEqual(out.newGroups, [{ name: "Travel", tabs: [info("c.test"), info("a.test")] }]);
    assert.deepEqual(out.skipped, [info("b.test")]);
  });

  it("moves tabs into an existing group from the plan or from the known names", () => {
    const state = plan();
    assert.equal(renameNewGroup(state, state.newGroups[0], "dev").kind, "moved");
    assert.equal(renameNewGroup(state, state.newGroups[0], "recipes", ["Recipes"]).kind, "moved");
    const out = buildFilteredPlan(state);
    assert.deepEqual(out.newGroups, []);
    assert.deepEqual(out.assignedToExisting.map((a) => [a.tabInfo.hostname, a.groupName]), [
      ["d.test", "Dev"], ["a.test", "Dev"], ["b.test", "Dev"], ["c.test", "Recipes"],
    ]);
  });
});

describe("renameNewGroup casing", () => {
  it("uses the live group's casing for every new group of that name", () => {
    const state = createPlanState({
      newGroups: [{ name: "Reading", tabs: [info("a.test")] }, { name: "recipes", tabs: [info("c.test")] }],
      rulePatches: [{ groupName: "recipes", titleTerms: [{ term: "soup" }] }],
    });
    renameNewGroup(state, state.newGroups[0], "RECIPES", ["Recipes"]);
    const out = buildFilteredPlan(state);
    assert.deepEqual(out.newGroups, []);
    assert.deepEqual(out.assignedToExisting.map((a) => a.groupName), ["Recipes", "Recipes"]);
    assert.deepEqual(out.rulePatches.map((p) => p.groupName), ["Recipes"]);
  });
});

const setup = (t, rules) => {
  const env = createFakeZenEnv({ workspaces: ["ws-a"], activeWorkspace: "ws-a" });
  t.after(env.install());
  const services = installMockServices({ [CONFIG.RULES_PREF]: JSON.stringify(rules) });
  t.after(services.restore);
  env.window.addEventListener = () => {};
  env.window.removeEventListener = () => {};
  const create = env.document.createElementNS.bind(env.document);
  env.document.createElementNS = (ns, tag) => {
    const el = create(ns, tag);
    el.focus = () => {};
    if (tag === "dialog") {
      el.showModal = () => {};
      el.close = () => {};
    }
    return el;
  };
  return env;
};

const fire = (el, type, extra = {}) => {
  const event = { type, target: el, defaultPrevented: false, stopPropagation() {}, ...extra };
  event.preventDefault = () => { event.defaultPrevented = true; };
  el.dispatchEvent(event);
  return event;
};

const open = (env, opts) => {
  const promise = showPreviewModal(opts);
  const dialog = env.document.querySelector(".zao-preview-dialog");
  const nameButton = (name) => dialog.querySelectorAll(".pm-group-rename").find((b) => b.textContent === name);
  const rename = (name, value, key = "Enter") => {
    fire(nameButton(name), "click");
    const input = dialog.querySelector(".pm-group-rename-input");
    assert.equal(input.getAttribute("aria-label"), `New group name for ${name}`);
    input.value = value;
    if (key === "blur") fire(input, "blur");
    else fire(input, "keydown", { key });
  };
  const press = (selector) => fire(dialog.querySelector(selector), "click");
  return { promise, dialog, nameButton, rename, press };
};

describe("preview modal rename", () => {
  const newPlan = () => ({
    newGroups: [{ name: "Reading", tabs: [info("a.test")] }, { name: "Travel", tabs: [info("c.test")] }],
    assignedToExisting: [{ tabInfo: info("d.test"), groupName: "Ops" }],
  });

  it("renames new groups only, on Enter or blur, without toggling the row", async (t) => {
    const env = setup(t, []);
    const { promise, dialog, nameButton, rename, press } = open(env, { plan: newPlan() });
    assert.equal(dialog.querySelectorAll(".pm-group-rename").length, 2);
    assert.equal(nameButton("Reading").getAttribute("aria-label"), "Rename new group Reading");
    rename("Reading", "News");
    rename("Travel", "Trips", "blur");
    rename("News", "");
    for (const toggle of dialog.querySelectorAll("[data-pm-toggle-group]")) {
      assert.equal(toggle.getAttribute("aria-pressed"), "true");
    }
    press(".zao-preview-btn-apply");
    assert.deepEqual((await promise).newGroups.map((g) => g.name), ["News", "Trips"]);
  });

  it("cancels on Escape without closing the dialog", async (t) => {
    const env = setup(t, []);
    const { promise, dialog, rename, press } = open(env, { plan: newPlan() });
    rename("Reading", "Nope", "Escape");
    assert.equal(dialog.querySelector(".pm-group-rename-input"), null);
    assert.equal(env.document.querySelectorAll(".zao-preview-dialog").length, 1);
    press(".zao-preview-btn-apply");
    assert.deepEqual((await promise).newGroups.map((g) => g.name), ["Reading", "Travel"]);
  });

  it("updates counts after merging or moving into a saved rule or live group", async (t) => {
    const env = setup(t, []);
    const { dialog, rename, press, promise } = open(env, {
      plan: newPlan(),
      rules: [{ name: "Dev", domains: [] }],
      liveGroupNames: ["Recipes"],
      existingBehavior: "always-add",
      newGroupBehavior: "auto-add",
    });
    const footer = () => dialog.querySelector(".pm-footer-meta").textContent;
    assert.equal(footer(), "Saves 2 rules");
    rename("Reading", "dev");
    assert.equal(footer(), "Saves 1 rule, 1 site");
    rename("Travel", "RECIPES");
    assert.equal(footer(), "Saves 1 site");
    press(".zao-preview-btn-apply");
    const out = await promise;
    assert.deepEqual(out.newGroups, []);
    assert.deepEqual(out.assignedToExisting.map((a) => a.groupName), ["Ops", "Dev", "Recipes"]);
  });

  it("redraws before applying when Apply is clicked from the rename field", async (t) => {
    const env = setup(t, []);
    const { promise, dialog, nameButton, press } = open(env, {
      plan: newPlan(),
      rules: [{ name: "Dev", domains: [] }],
      existingBehavior: "always-add",
      newGroupBehavior: "auto-add",
    });
    fire(nameButton("Reading"), "click");
    const input = dialog.querySelector(".pm-group-rename-input");
    input.value = "Dev";
    fire(dialog, "pointerdown");
    fire(input, "blur");
    fire(dialog, "pointerup");
    press(".zao-preview-btn-apply");
    assert.equal(env.document.querySelectorAll(".zao-preview-dialog").length, 1);
    assert.equal(dialog.querySelector(".pm-footer-meta").textContent, "Saves 1 rule, 1 site");
    press(".zao-preview-btn-apply");
    assert.deepEqual((await promise).assignedToExisting.map((a) => a.groupName), ["Ops", "Dev"]);
  });

  it("never writes rules in Preview Only, even after renaming onto a saved rule", async (t) => {
    const rules = [{ name: "Dev", domains: ["x.test"] }];
    const env = setup(t, rules);
    const services = installMockServices({
      [CONFIG.RULES_PREF]: JSON.stringify(rules),
      [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "identify-only",
    });
    t.after(services.restore);
    const el = env.addTab("ws-a", { url: "https://a.test/", title: "A" });
    const { promise, dialog, rename, press } = open(env, {
      plan: { newGroups: [{ name: "Reading", tabs: [{ ...info("a.test"), _tab: el }] }] },
      rules: readRulesPref(),
      existingBehavior: "always-add",
      newGroupBehavior: "identify-only",
    });
    rename("Reading", "Dev");
    assert.equal(dialog.querySelector(".pm-footer-meta").textContent, "No rules changed");
    press(".zao-preview-btn-apply");
    applyPass2(await promise, "ws-a", readRulesPref());
    assert.deepEqual(readRulesPref().map((r) => r.domains), [["x.test"]]);
  });

  for (const [label, target, expected] of [
    ["a merge", "travel", [{ name: "Dev", domains: ["x.test"] }, { name: "Travel", domains: ["a.test"] }]],
    ["a move into a saved rule", "dev", [{ name: "Dev", domains: ["x.test", "a.test"] }]],
  ]) {
    it(`writes only marked hosts under the right rule after ${label}`, async (t) => {
      const rules = [{ name: "Dev", domains: ["x.test"] }];
      const env = setup(t, rules);
      const tab = (host) => {
        const el = env.addTab("ws-a", { url: `https://${host}/`, title: host });
        return { tabId: host, hostname: host, url: `https://${host}/`, _tab: el };
      };
      const { promise, dialog, rename, press } = open(env, {
        plan: {
          newGroups: [
            { name: "Reading", tabs: [tab("a.test"), tab("b.test")] },
            { name: "Travel", tabs: [tab("c.test")] },
          ],
        },
        rules: readRulesPref(),
        policy: BRAINSTORM_REVIEW_POLICY,
      });
      const chip = dialog.querySelectorAll("[data-pm-state]")
        .find((el) => el.getAttribute("aria-label").startsWith("a.test,"));
      fire(chip, "click"); // move -> skip
      fire(dialog.querySelectorAll("[data-pm-state]")
        .find((el) => el.getAttribute("aria-label").startsWith("a.test,")), "click"); // skip -> save
      rename("Reading", target);
      press(".zao-preview-btn-apply");
      applyPass2(await promise, "ws-a", readRulesPref(), { policy: BRAINSTORM_REVIEW_POLICY });
      assert.deepEqual(readRulesPref().map(({ name, domains }) => ({ name, domains })), expected);
    });
  }
});
