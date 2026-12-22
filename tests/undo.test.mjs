import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { ARIA_LABEL_ATTR, CONFIG, ZEN_UNSET_LABEL } from "../modules/config.mjs";
import { ARIA_HIDDEN_ATTR, TAB_GROUP_TAG, COLLAPSED_ATTR } from "../modules/tabs.mjs";
import {
  GROUP_STYLE_CLASSES,
  GROUP_STYLE_PROPS,
  NATIVE_TAB_GROUP_COLOR_PROPS,
  applyGroupAppearance,
  applyGroupColor,
  clearGroupColor,
  findGroupByLabel,
  getWorkspaceFolderGroups,
} from "../modules/groups.mjs";
import { handleOrganizeClick, resetActiveRunForTests } from "../modules/click-handler.mjs";
import {
  captureWorkspaceSnapshot,
  clearUndoSnapshot,
  commitUndoSnapshotIfChanged,
  hasUndoSnapshot,
  isUndoInProgress,
  resetUndoSnapshotsForTests,
  undoLastOrganize,
} from "../modules/undo.mjs";
import {
  isUndoShortcutEvent,
  setupTabContextMenu,
  setupTabGroupContextMenu,
  setupTabGroupCreateHook,
  setupUndoShortcut,
  teardownTabContextMenu,
  teardownTabGroupContextMenu,
  teardownUndoShortcut,
} from "../modules/browser-hooks.mjs";
import { createFakeZenEnv, stubModalDialogs } from "./helpers/fake-gbrowser.mjs";
import { installMockServices } from "./helpers/mock-prefs.mjs";

const makeAbortError = (msg = "Aborted") => {
  const err = new Error(msg);
  err.name = "AbortError";
  return err;
};

const createDeferred = () => {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
};

const createMenuPopup = (env, id) => {
  const menu = env.document.createXULElement("menupopup");
  menu.id = id;
  env.document.documentElement.appendChild(menu);
  return menu;
};

const POPUP_SHOWING_EVENT = "popupshowing"; // dupe:allow DOM event name under test

const stubOllamaFetch = (onGenerate) => {
  globalThis.fetch = async (url, opts = {}) =>
    String(url).includes("/api/tags")
      ? { ok: true, json: async () => ({ models: [{ name: "test-model" }] }) }
      : onGenerate(url, opts);
};

const startHangingOllamaRun = async (prefs, startTime = 1000) => {
  prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "ollama");
  const started = createDeferred();
  stubOllamaFetch((_url, opts) => {
    started.resolve();
    return new Promise((_res, rej) => {
      opts.signal?.addEventListener("abort", () => rej(makeAbortError()), { once: true });
    });
  });
  const runPromise = handleOrganizeClick({ now: () => startTime });
  await started.promise;
  return { runPromise };
};

const BASE_PREFS = Object.freeze({
  [CONFIG.RULES_PREF]: JSON.stringify([
    { name: "Dev", domains: ["github.com"], titleTerms: [], color: "blue" },
    { name: "Docs", domains: ["developer.mozilla.org"], titleTerms: [], color: "#2288cc" },
  ]),
  [CONFIG.AI_OLLAMA_HOST_PREF]: "http://127.0.0.1:11434",
  [CONFIG.AI_OLLAMA_MODEL_PREF]: "test-model",
  [CONFIG.AI_ENGINE_PREF]: "ollama",
  [CONFIG.AI_EXISTING_BEHAVIOR_PREF]: "transient",
  [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "transient",
  [CONFIG.SORT_BY_RULE_ORDER_PREF]: true,
  [CONFIG.BREAK_UP_AI_OFF_PREF]: true,
  [CONFIG.KEEP_COLLAPSED_PREF]: false,
});

const setupUndoEnv = (t, extraPrefs = {}, envOpts = {}) => {
  const env = createFakeZenEnv({
    workspaces: ["ws-a", "ws-b"],
    activeWorkspace: "ws-a",
    ...envOpts,
  });
  const restoreEnv = env.install();
  const { prefs, restore: restoreServices } = installMockServices({
    ...BASE_PREFS,
    ...extraPrefs,
  });
  const prevFetch = globalThis.fetch;

  t.after(() => {
    teardownUndoShortcut();
    teardownTabGroupContextMenu();
    teardownTabContextMenu();
    resetActiveRunForTests();
    resetUndoSnapshotsForTests();
    globalThis.fetch = prevFetch;
    restoreServices();
    restoreEnv();
  });

  return { env, prefs };
};

const assertNoInvalidColorVars = (groupEl) => {
  for (const prop of NATIVE_TAB_GROUP_COLOR_PROPS) {
    assert.notEqual(
      groupEl.style.getPropertyValue(prop),
      "var(--tab-group-)",
      `${prop} must not contain invalid var(--tab-group-)`,
    );
  }
};

const assertUncoloredGroup = (groupEl) => {
  assert.equal(groupEl.getAttribute("color"), null);
  for (const prop of NATIVE_TAB_GROUP_COLOR_PROPS) {
    assert.equal(groupEl.style.getPropertyValue(prop), "", `${prop} must be cleared`);
  }
  assert.equal(groupEl.style.getPropertyValue("--tab-group-line-color"), "");
};

const spyOnSetter = (obj, prop) => {
  const desc = Object.getOwnPropertyDescriptor(obj, prop);
  const calls = [];
  Object.defineProperty(obj, prop, {
    configurable: true,
    get: desc.get,
    set(val) {
      calls.push(val);
      desc.set.call(this, val);
    },
  });
  return { calls, restore: () => Object.defineProperty(obj, prop, desc) };
};

const assertDevUndone = (env, wsId, tab) => {
  assert.equal(undoLastOrganize(wsId).undone, true);
  assert.equal(findGroupByLabel("Dev", wsId), null);
  assert.equal(tab.parentNode, env.getWorkspace(wsId).tabsContainer);
};

const getDirectChildLabels = (container) =>
  Array.from(container.children)
    .filter((el) => el.id !== "tabbrowser-arrowscrollbox-periphery")
    .map((el) => {
      if (el.tagName === TAB_GROUP_TAG && !el.hasAttribute("split-view-group")) {
        return `G:${el.getAttribute("label") || ""}`;
      }
      if (el.hasAttribute("split-view-group") || el.tagName === "tab-split-view-wrapper") {
        return `S:${el.querySelectorAll("tab").map((t) => t.getAttribute("label")).join("+")}`;
      }
      return `T:${el.getAttribute("label") || ""}`;
    });

describe("transactional layout-only undo", () => {
  it("reverts full Pass 1 + Pass 2 organize including colors, collapse state, and exact order", async (t) => {
    const { env, prefs } = setupUndoEnv(t);
    const rulesBefore = prefs.getStringPref(CONFIG.RULES_PREF);

    const emptyTab = env.addTab("ws-a", { url: "about:blank", title: "Empty", empty: true });
    const docsGroup = env.addGroup("ws-a", { label: "Docs", color: "purple", collapsed: true });
    applyGroupColor(docsGroup, "#ff00aa");
    const docsTab1 = env.addTab("ws-a", { url: "https://developer.mozilla.org/a", title: "MDN-A", group: docsGroup });
    const docsTab2 = env.addTab("ws-a", { url: "https://developer.mozilla.org/b", title: "MDN-B", group: docsGroup });
    const devGroup = env.addGroup("ws-a", { label: "Dev", color: "green", collapsed: false });
    const devTab1 = env.addTab("ws-a", { url: "https://github.com/a", title: "GH-A", group: devGroup });
    const looseDev = env.addTab("ws-a", { url: "https://github.com/b", title: "GH-B" });
    const recipe1 = env.addTab("ws-a", { url: "https://recipe1.test/", title: "Pasta" });
    const recipe2 = env.addTab("ws-a", { url: "https://recipe2.test/", title: "Bread" });

    // Intentionally flip rule order vs DOM order so organize reorders groups too.
    const tabsContainer = env.getWorkspace("ws-a").tabsContainer;
    const preOrder = getDirectChildLabels(tabsContainer);
    const preDocsOrder = docsGroup.groupContainer.children.map((el) => el.getAttribute("label"));
    const preDevOrder = devGroup.groupContainer.children.map((el) => el.getAttribute("label"));

    stubOllamaFetch(async () => ({
      ok: true,
      json: async () => ({ response: JSON.stringify({ 0: "Cooking", 1: "Cooking" }) }),
    }));

    await handleOrganizeClick({ now: () => 1000 });
    assert.equal(hasUndoSnapshot("ws-a"), true);
    assert.ok(findGroupByLabel("Cooking", "ws-a"));
    assert.equal(devGroup.contains(looseDev), true);
    assert.equal(docsGroup.style.getPropertyValue("--tab-group-color"), "#2288cc");

    const res = undoLastOrganize("ws-a");
    assert.equal(res.undone, true);
    assert.equal(findGroupByLabel("Cooking", "ws-a"), null);
    assert.deepEqual(getDirectChildLabels(tabsContainer), preOrder);
    assert.deepEqual(docsGroup.groupContainer.children.map((el) => el.getAttribute("label")), preDocsOrder);
    assert.deepEqual(devGroup.groupContainer.children.map((el) => el.getAttribute("label")), preDevOrder);
    assert.equal(tabsContainer.firstChild, emptyTab);
    assert.equal(docsGroup.style.getPropertyValue("--tab-group-color"), "#ff00aa");
    assert.equal(docsGroup.getAttribute("color"), null);
    assertNoInvalidColorVars(docsGroup);
    assert.equal(docsGroup.hasAttribute(COLLAPSED_ATTR), true);
    assert.equal(devGroup.color, "green");
    assert.equal(devGroup.style.getPropertyValue(GROUP_STYLE_PROPS.color), "var(--tab-group-green)");
    assertNoInvalidColorVars(devGroup);
    assert.equal(devGroup.hasAttribute(COLLAPSED_ATTR), false);
    assert.equal(docsGroup.contains(docsTab1), true);
    assert.equal(docsGroup.contains(docsTab2), true);
    assert.equal(devGroup.contains(devTab1), true);
    assert.equal(tabsContainer.contains(looseDev), true);
    assert.equal(tabsContainer.contains(recipe1), true);
    assert.equal(tabsContainer.contains(recipe2), true);
    assert.equal(prefs.getStringPref(CONFIG.RULES_PREF), rulesBefore);
  });

  it("restores surviving tabs and order cleanly when a tab is closed before Undo", async (t) => {
    const { env } = setupUndoEnv(t, { [CONFIG.AI_ENGINE_PREF]: "off" });
    env.addTab("ws-a", { url: "https://example.org/1", title: "One" });
    const closedTab = env.addTab("ws-a", { url: "https://github.com/closed", title: "Closed" });
    const keptTab = env.addTab("ws-a", { url: "https://github.com/kept", title: "Kept" });
    env.addTab("ws-a", { url: "https://example.org/2", title: "Two" });

    await handleOrganizeClick({ now: () => 1000 });
    assert.ok(findGroupByLabel("Dev", "ws-a"));

    closedTab.close();
    const res = undoLastOrganize("ws-a");
    assert.equal(res.undone, true);
    assert.ok(res.skipped >= 1);
    assert.equal(findGroupByLabel("Dev", "ws-a"), null);
    assert.deepEqual(
      getDirectChildLabels(env.getWorkspace("ws-a").tabsContainer),
      ["T:One", "T:Kept", "T:Two"],
    );
    assert.equal(keptTab.parentNode, env.getWorkspace("ws-a").tabsContainer);
  });

  it("recreates a dissolved stale group with original label, color, collapsed state, and TabGroupCreate guard", async (t) => {
    const { env, prefs } = setupUndoEnv(t, {
      [CONFIG.AI_ENGINE_PREF]: "off",
      [CONFIG.COLLAPSED_GROUPS_PREF]: JSON.stringify(["Stale"]),
      // Conflicting rule color only to verify TabGroupCreate restore is suppressed while undoing.
      [CONFIG.RULES_PREF]: JSON.stringify([
        { name: "Dev", domains: ["github.com"], titleTerms: [], color: "blue" },
      ]),
    });

    const staleGroup = env.addGroup("ws-a", { label: "Stale", color: "orange", collapsed: true });
    const t1 = env.addTab("ws-a", { url: "https://stale1.test/", title: "S1", group: staleGroup });
    const t2 = env.addTab("ws-a", { url: "https://stale2.test/", title: "S2", group: staleGroup });
    const ungrouped = env.addTab("ws-a", { url: "https://other.test/", title: "Other" });

    // Emit TabGroupCreate whenever addTabGroup creates a group and install the hook.
    let sawUndoInProgress = false;
    const origAddTabGroup = env.gBrowser.addTabGroup.bind(env.gBrowser);
    env.gBrowser.addTabGroup = (tabs, opts) => {
      const created = origAddTabGroup(tabs, opts);
      sawUndoInProgress = isUndoInProgress();
      env.gBrowser.tabContainer.dispatchEvent?.({ type: "TabGroupCreate", target: created });
      return created;
    };
    env.gBrowser.tabContainer._listeners = new Map();
    env.gBrowser.tabContainer.addEventListener = (type, fn) => {
      const list = env.gBrowser.tabContainer._listeners.get(type) || [];
      list.push(fn);
      env.gBrowser.tabContainer._listeners.set(type, list);
    };
    env.gBrowser.tabContainer.dispatchEvent = (evt) => {
      for (const fn of env.gBrowser.tabContainer._listeners.get(evt.type) || []) fn(evt);
    };
    setupTabGroupCreateHook();

    await handleOrganizeClick({ now: () => 1000 });
    assert.equal(findGroupByLabel("Stale", "ws-a"), null);

    // Put a conflicting rule for "Stale" and clear COLLAPSED_GROUPS_PREF so we
    // verify TabGroupCreate is guarded AND Undo persists the recreated collapse state.
    prefs.setStringPref(
      CONFIG.RULES_PREF,
      JSON.stringify([{ name: "Stale", domains: ["x.test"], color: "red" }]),
    );
    prefs.setStringPref(CONFIG.COLLAPSED_GROUPS_PREF, JSON.stringify([]));

    const res = undoLastOrganize("ws-a");
    assert.equal(res.undone, true);
    assert.equal(sawUndoInProgress, true);
    assert.equal(isUndoInProgress(), false);

    // Let any deferred setTimeout(..., 0) from TabGroupCreate flush (must be none).
    await new Promise((resolve) => setTimeout(resolve, 10));

    const recreated = findGroupByLabel("Stale", "ws-a");
    assert.ok(recreated);
    assert.equal(recreated.color, "orange");
    assert.equal(recreated.style.getPropertyValue(GROUP_STYLE_PROPS.color), "var(--tab-group-orange)");
    assertNoInvalidColorVars(recreated);
    assert.equal(recreated.hasAttribute(COLLAPSED_ATTR), true);
    assert.deepEqual(JSON.parse(prefs.getStringPref(CONFIG.COLLAPSED_GROUPS_PREF)), ["Stale"]);
    assert.deepEqual(recreated.groupContainer.children, [t1, t2]);
    assert.deepEqual(
      getDirectChildLabels(env.getWorkspace("ws-a").tabsContainer),
      ["G:Stale", "T:Other"],
    );
    assert.equal(ungrouped.parentNode, env.getWorkspace("ws-a").tabsContainer);
  });

  it("commits undo snapshot when Pass 2 is cancelled after Pass 1 moved tabs", async (t) => {
    const { env, prefs } = setupUndoEnv(t);
    const devTab = env.addTab("ws-a", { url: "https://github.com/repo", title: "Repo" });
    env.addTab("ws-a", { url: "https://recipe.test/", title: "Soup" });

    const { runPromise } = await startHangingOllamaRun(prefs, 1000);
    await handleOrganizeClick({ now: () => 1500 });
    await runPromise;

    assert.ok(findGroupByLabel("Dev", "ws-a"));
    assert.equal(hasUndoSnapshot("ws-a"), true);
    assertDevUndone(env, "ws-a", devTab);
  });

  it("does not record no-op runs and preserves prior snapshot when a tab closes mid-abort", async (t) => {
    const { env, prefs } = setupUndoEnv(t, { [CONFIG.AI_ENGINE_PREF]: "off" });
    const devTab = env.addTab("ws-a", { url: "https://github.com/repo", title: "Repo" });
    const otherTab = env.addTab("ws-a", { url: "https://other.test/", title: "Other" });

    // First run does real work -> stores a valid snapshot.
    await handleOrganizeClick({ now: () => 1000 });
    assert.equal(hasUndoSnapshot("ws-a"), true);
    const preSnapAfterFirst = captureWorkspaceSnapshot("ws-a");
    assert.equal(commitUndoSnapshotIfChanged("ws-a", preSnapAfterFirst), false);

    // Second run with AI off does nothing -> must NOT overwrite the valid snapshot.
    await handleOrganizeClick({ now: () => 2000 });
    assert.equal(hasUndoSnapshot("ws-a"), true);

    // Enable Ollama for a no-op Pass 1 run, close a tab mid-await, then abort.
    // Place tempTab at the top so pre-Pass-2 ungrouped-to-top ordering is a true no-op.
    const tempTab = env.addTab("ws-a", { url: "https://temp.test/", title: "Temp" });
    const wsATabs = env.getWorkspace("ws-a").tabsContainer;
    wsATabs.insertBefore(tempTab, wsATabs.firstChild);
    const { runPromise } = await startHangingOllamaRun(prefs, 3000);
    tempTab.close();
    await handleOrganizeClick({ now: () => 3500 });
    await runPromise;

    // Prior snapshot from run 1 is still intact and undoes Dev group creation.
    assertDevUndone(env, "ws-a", devTab);
    assert.equal(otherTab.parentNode, env.getWorkspace("ws-a").tabsContainer);
  });

  it("keeps split views (including split-only dissolved groups), Glance, pinned, essential, and zen-empty-tab safe", async (t) => {
    const { env } = setupUndoEnv(t, { [CONFIG.AI_ENGINE_PREF]: "off" });
    const emptyTab = env.addTab("ws-a", { url: "about:blank", title: "Empty", empty: true });
    const pinnedTab = env.addTab("ws-a", { url: "https://pinned.test/", title: "Pinned", pinned: true });
    const essentialTab = env.addTab("ws-a", { url: "https://ess.test/", title: "Ess", essential: true });
    const splitOnlyGroup = env.addGroup("ws-a", { label: "SplitOnly", color: "cyan", collapsed: false });
    const split = env.addSplitView("ws-a", [], { group: splitOnlyGroup });
    const st1 = env.addTab("ws-a", { url: "https://s1.test/", title: "S1", splitView: split });
    const st2 = env.addTab("ws-a", { url: "https://s2.test/", title: "S2", splitView: split });
    const hostTab = env.addTab("ws-a", { url: "https://github.com/h", title: "Host" });
    const content = env.document.createElement("vbox");
    content.className = "tab-content";
    hostTab.appendChild(content);
    const glanceTab = env.addTab("ws-a", { url: "https://glance.test/", title: "Glance", glance: true });
    content.appendChild(glanceTab);

    // Verify addTabGroup([], opts) removes the group and returns null (Zen 1.27b behavior).
    assert.equal(env.gBrowser.addTabGroup([], { insertBefore: emptyTab, label: "Empty" }), null);

    await handleOrganizeClick({ now: () => 1000 });
    assert.equal(findGroupByLabel("SplitOnly", "ws-a"), null);
    assert.equal(split.parentNode, env.getWorkspace("ws-a").tabsContainer);

    const res = undoLastOrganize("ws-a");
    assert.equal(res.undone, true);

    const recreated = findGroupByLabel("SplitOnly", "ws-a");
    assert.ok(recreated);
    assert.equal(recreated.color, "cyan");
    assert.equal(recreated.style.getPropertyValue(GROUP_STYLE_PROPS.color), "var(--tab-group-cyan)");
    assertNoInvalidColorVars(recreated);
    assert.equal(split.parentNode, recreated.groupContainer);
    assert.equal(st1.parentNode, split.groupContainer);
    assert.equal(st2.parentNode, split.groupContainer);
    assert.equal(glanceTab.parentNode, content);

    const topChildren = env.getWorkspace("ws-a").tabsContainer.children;
    assert.equal(topChildren[0], emptyTab);
    assert.equal(topChildren[1], pinnedTab);
    assert.equal(topChildren[2], essentialTab);
  });

  it("recovers surviving plain tabs and split views if addTabGroup fails during Undo", async (t) => {
    const { env } = setupUndoEnv(t, { [CONFIG.AI_ENGINE_PREF]: "off" });
    const staleGroup = env.addGroup("ws-a", { label: "Broken", color: "yellow" });
    const plain = env.addTab("ws-a", { url: "https://github.com/stranded", title: "Stranded", group: staleGroup });
    const split = env.addSplitView("ws-a", [], { group: staleGroup });
    env.addTab("ws-a", { url: "https://s1.test/", title: "S1", splitView: split });
    env.addTab("ws-a", { url: "https://s2.test/", title: "S2", splitView: split });

    await handleOrganizeClick({ now: () => 1000 });
    assert.equal(findGroupByLabel("Broken", "ws-a"), null);
    const devGroup = findGroupByLabel("Dev", "ws-a");
    assert.ok(devGroup.contains(plain));

    const origAddTabGroup = env.gBrowser.addTabGroup.bind(env.gBrowser);
    env.gBrowser.addTabGroup = () => {
      throw new Error("Simulated addTabGroup failure");
    };
    const res = undoLastOrganize("ws-a");
    env.gBrowser.addTabGroup = origAddTabGroup;

    assert.equal(res.undone, true);
    assert.equal(findGroupByLabel("Broken", "ws-a"), null);
    assert.equal(findGroupByLabel("Dev", "ws-a"), null);
    assert.equal(plain.parentNode, env.getWorkspace("ws-a").tabsContainer);
    assert.equal(split.parentNode, env.getWorkspace("ws-a").tabsContainer);
  });

  it("reverts pure reorder-only organize runs with zero group moves", async (t) => {
    const { env } = setupUndoEnv(t, { [CONFIG.AI_ENGINE_PREF]: "off" });
    const docsGroup = env.addGroup("ws-a", { label: "Docs", color: "#2288cc" });
    env.addTab("ws-a", { url: "https://developer.mozilla.org/doc", title: "MDN", group: docsGroup });
    const devGroup = env.addGroup("ws-a", { label: "Dev", color: "blue" });
    env.addTab("ws-a", { url: "https://github.com/repo", title: "GH", group: devGroup });

    const tabsContainer = env.getWorkspace("ws-a").tabsContainer;
    const preOrder = getDirectChildLabels(tabsContainer);
    assert.deepEqual(preOrder, ["G:Docs", "G:Dev"]);

    await handleOrganizeClick({ now: () => 1000 });
    assert.deepEqual(getDirectChildLabels(tabsContainer), ["G:Dev", "G:Docs"]);
    assert.equal(hasUndoSnapshot("ws-a"), true);

    assert.equal(undoLastOrganize("ws-a").undone, true);
    assert.deepEqual(getDirectChildLabels(tabsContainer), preOrder);
  });

  it("reverts pure appearance-sync organize runs including gradients, icons, custom icons, minimal mode, and label setter", async (t) => {
    const dataUrl = "data:image/png;base64,AAAA";
    const { env, prefs } = setupUndoEnv(t, {
      [CONFIG.AI_ENGINE_PREF]: "off",
      [CONFIG.SORT_BY_RULE_ORDER_PREF]: false,
      [CONFIG.GRADIENT_STYLE_PREF]: "left-right",
      [CONFIG.CUSTOM_ICONS_PREF]: JSON.stringify([
        { id: "custom:star", name: "Star", dataUrl },
      ]),
      [CONFIG.MINIMAL_STYLE_PREF]: false,
      [CONFIG.RULES_PREF]: JSON.stringify([
        { name: "Dev", domains: ["github.com"], color: "blue", color2: "purple", icon: "custom:star" },
        { name: "Docs", domains: ["developer.mozilla.org"], color: "#2288cc", icon: "📘" },
        { name: "Plain", domains: ["plain.test"] },
      ]),
    });

    const devGroup = env.addGroup("ws-a", { label: "Dev", color: "green" });
    env.addTab("ws-a", { url: "https://github.com/a", title: "GH", group: devGroup });
    const docsGroup = env.addGroup("ws-a", { label: "Docs" });
    docsGroup.classList.add(GROUP_STYLE_CLASSES.minimal);
    applyGroupAppearance(docsGroup, { icon: "📝" });
    env.addTab("ws-a", { url: "https://developer.mozilla.org/a", title: "MDN", group: docsGroup });
    const plainGroup = env.addGroup("ws-a", { label: "Plain", color: "red" });
    env.addTab("ws-a", { url: "https://plain.test/a", title: "Plain", group: plainGroup });

    // Pure appearance-sync run (same order, same tab memberships).
    await handleOrganizeClick({ now: () => 1000 });
    assert.equal(hasUndoSnapshot("ws-a"), true);
    assert.equal(devGroup.classList.contains(GROUP_STYLE_CLASSES.hasGradient), true);
    assert.equal(devGroup.classList.contains(GROUP_STYLE_CLASSES.hasCustomIcon), true);
    assert.equal(docsGroup.classList.contains(GROUP_STYLE_CLASSES.minimal), false);
    assert.equal(docsGroup.style.getPropertyValue(GROUP_STYLE_PROPS.color), "#2288cc");
    assertUncoloredGroup(plainGroup);

    // Mutate label via setter to verify Undo restores via groupEl.label setter.
    plainGroup.label = "Renamed";
    const labelSpy = spyOnSetter(plainGroup, "label");

    assert.equal(undoLastOrganize("ws-a").undone, true);
    assert.ok(labelSpy.calls.length >= 1, "expected Undo to restore label via groupEl.label setter");
    assert.equal(plainGroup.label, "Plain");
    assert.equal(plainGroup.querySelector(".tab-group-label").getAttribute(ARIA_LABEL_ATTR), "Plain");
    assert.equal(plainGroup.color, "red");
    assert.equal(plainGroup.style.getPropertyValue(GROUP_STYLE_PROPS.color), "var(--tab-group-red)");
    assertNoInvalidColorVars(plainGroup);

    // Dev had named green with no gradient or icon.
    assert.equal(devGroup.color, "green");
    assert.equal(devGroup.style.getPropertyValue(GROUP_STYLE_PROPS.color), "var(--tab-group-green)");
    assert.equal(devGroup.classList.contains(GROUP_STYLE_CLASSES.hasGradient), false);
    assert.equal(devGroup.style.getPropertyValue(GROUP_STYLE_PROPS.gradient), "");
    assert.equal(devGroup.classList.contains(GROUP_STYLE_CLASSES.hasIcon), false);
    assert.equal(devGroup.classList.contains(GROUP_STYLE_CLASSES.hasCustomIcon), false);
    assert.equal(devGroup.style.getPropertyValue(GROUP_STYLE_PROPS.icon), "");
    assert.equal(devGroup.style.getPropertyValue(GROUP_STYLE_PROPS.iconUrl), "");
    assertNoInvalidColorVars(devGroup);

    // Docs had minimal mode, no color, and emoji icon.
    assert.equal(docsGroup.classList.contains(GROUP_STYLE_CLASSES.minimal), true);
    assertUncoloredGroup(docsGroup);
    assert.equal(docsGroup.classList.contains(GROUP_STYLE_CLASSES.hasIcon), true);
    assert.equal(docsGroup.classList.contains(GROUP_STYLE_CLASSES.hasCustomIcon), false);
    assert.equal(docsGroup.style.getPropertyValue(GROUP_STYLE_PROPS.icon), JSON.stringify("📝"));
    assertNoInvalidColorVars(docsGroup);

    // Reverse transition: switch to minimal mode and undo back to custom icon + gradient.
    prefs.setBoolPref(CONFIG.MINIMAL_STYLE_PREF, true);
    await handleOrganizeClick({ now: () => 2000 });
    assert.equal(devGroup.classList.contains(GROUP_STYLE_CLASSES.minimal), true);
    assert.equal(devGroup.classList.contains(GROUP_STYLE_CLASSES.hasGradient), false);

    assert.equal(undoLastOrganize("ws-a").undone, true);
    assert.equal(devGroup.classList.contains(GROUP_STYLE_CLASSES.minimal), false);
    assert.equal(devGroup.color, "green");
    assert.equal(devGroup.style.getPropertyValue(GROUP_STYLE_PROPS.color), "var(--tab-group-green)");
    assertNoInvalidColorVars(devGroup);
  });

  it("skips post-organize pinned, essential, split/unsplit, and cross-workspace tabs and keeps hasUndoSnapshot aligned", async (t) => {
    const { env } = setupUndoEnv(t, { [CONFIG.AI_ENGINE_PREF]: "off" });

    // Plain tab merged into a split view after organize -> hasUndoSnapshot must prune and return false.
    const soleTab = env.addTab("ws-a", { url: "https://github.com/solo", title: "Solo" });
    await handleOrganizeClick({ now: () => 1000 });
    assert.equal(hasUndoSnapshot("ws-a"), true);
    const splitAfter = env.addSplitView("ws-a", [soleTab]);
    assert.equal(hasUndoSnapshot("ws-a"), false);
    assert.deepEqual(undoLastOrganize("ws-a"), { undone: false, reason: "empty" });
    splitAfter.remove();

    // Split view unsplit after organize -> hasUndoSnapshot must prune and return false.
    const stale = env.addGroup("ws-a", { label: "TempSplit", color: "teal" });
    const splitOrig = env.addSplitView("ws-a", [], { group: stale });
    const unsplitTab = env.addTab("ws-a", { url: "https://u1.test/", title: "U1", splitView: splitOrig });
    await handleOrganizeClick({ now: () => 2000 });
    assert.equal(hasUndoSnapshot("ws-a"), true);
    env.getWorkspace("ws-a").tabsContainer.appendChild(unsplitTab);
    splitOrig.remove();
    assert.equal(hasUndoSnapshot("ws-a"), false);
    unsplitTab.remove();

    // Pinned, essential, and moved-to-other-workspace tabs are skipped while surviving tabs restore.
    const pinnedLater = env.addTab("ws-a", { url: "https://github.com/pin", title: "PinLater" });
    const essLater = env.addTab("ws-a", { url: "https://github.com/ess", title: "EssLater" });
    const movedLater = env.addTab("ws-a", { url: "https://github.com/move", title: "MoveLater" });
    const surviving = env.addTab("ws-a", { url: "https://github.com/keep", title: "Keep" });

    await handleOrganizeClick({ now: () => 3000 });
    const devGroup = findGroupByLabel("Dev", "ws-a");
    assert.ok(devGroup);

    pinnedLater.pinned = true;
    essLater.setAttribute("zen-essential", "true");
    movedLater.moveToWorkspace("ws-b");

    const res = undoLastOrganize("ws-a");
    assert.equal(res.undone, true);
    assert.ok(res.skipped >= 3);
    assert.equal(surviving.parentNode, env.getWorkspace("ws-a").tabsContainer);
    assert.equal(pinnedLater.pinned, true);
    assert.equal(essLater.hasAttribute("zen-essential"), true);
    assert.equal(movedLater.parentNode, env.getWorkspace("ws-b").tabsContainer);
  });

  it("isolates undo per workspace, consumes depth-1 snapshot, and blocks while busy", async (t) => {
    const { env, prefs } = setupUndoEnv(t, { [CONFIG.AI_ENGINE_PREF]: "off" });
    const tabA = env.addTab("ws-a", { url: "https://github.com/a", title: "A" });
    env.addTab("ws-b", { url: "https://github.com/b", title: "B" });

    await handleOrganizeClick({ now: () => 1000 });
    env.gZenWorkspaces.switchWorkspace("ws-b");
    await handleOrganizeClick({ now: () => 2000 });

    assert.equal(hasUndoSnapshot("ws-a"), true);
    assert.equal(hasUndoSnapshot("ws-b"), true);

    // Block while another organize run is active without consuming snapshot.
    // Place waitTab at the top so pre-Pass-2 ungrouped-to-top ordering is a true no-op.
    const waitTab = env.addTab("ws-a", { url: "https://wait.test/", title: "Wait" });
    const wsATabs = env.getWorkspace("ws-a").tabsContainer;
    wsATabs.insertBefore(waitTab, wsATabs.firstChild);
    env.gZenWorkspaces.switchWorkspace("ws-a");
    const { runPromise: busyRun } = await startHangingOllamaRun(prefs, 3000);

    const busyRes = undoLastOrganize("ws-a");
    assert.equal(busyRes.undone, false);
    assert.equal(busyRes.reason, "busy");
    assert.equal(hasUndoSnapshot("ws-a"), true);

    await handleOrganizeClick({ now: () => 3500 });
    await busyRun;

    // Undo in Workspace A leaves Workspace B untouched and consumes Workspace A snapshot.
    const resA = undoLastOrganize("ws-a");
    assert.equal(resA.undone, true);
    assert.equal(findGroupByLabel("Dev", "ws-a"), null);
    assert.equal(tabA.parentNode, env.getWorkspace("ws-a").tabsContainer);
    assert.ok(findGroupByLabel("Dev", "ws-b"));
    assert.equal(hasUndoSnapshot("ws-a"), false);
    assert.equal(hasUndoSnapshot("ws-b"), true);
    assert.deepEqual(undoLastOrganize("ws-a"), { undone: false, reason: "empty" });
  });

  it("returns false from hasUndoSnapshot and clears snapshot when all captured tabs close", async (t) => {
    const { env } = setupUndoEnv(t, { [CONFIG.AI_ENGINE_PREF]: "off" });
    const tab = env.addTab("ws-a", { url: "https://github.com/only", title: "Only" });

    await handleOrganizeClick({ now: () => 1000 });
    assert.equal(hasUndoSnapshot("ws-a"), true);

    tab.close();
    assert.equal(hasUndoSnapshot("ws-a"), false);
    assert.deepEqual(undoLastOrganize("ws-a"), { undone: false, reason: "empty" });
  });

  it("keeps uncolored groups uncolored after organize and Undo despite private native colorCode", async (t) => {
    const { env, prefs } = setupUndoEnv(t, {
      [CONFIG.AI_ENGINE_PREF]: "off",
      [CONFIG.RULES_PREF]: JSON.stringify([
        { name: "Uncolored", domains: ["plain.test"] },
      ]),
    });

    const seed = env.addTab("ws-a", { url: "https://plain.test/1", title: "P1" });
    const extra = env.addTab("ws-a", { url: "https://plain.test/2", title: "P2" });
    const group = env.gBrowser.addTabGroup([seed], { insertBefore: seed, label: "Uncolored" });
    // addTabGroup assigned a default private native color (like Zen 1.27b).
    assert.ok(group.color);
    clearGroupColor(group);
    // Hidden native #colorCode survives clearGroupColor, while inline vars are gone.
    assert.ok(group.color);
    assertUncoloredGroup(group);

    await handleOrganizeClick({ now: () => 1000 });
    assert.equal(group.contains(extra), true);
    assertUncoloredGroup(group);

    const colorSpy = spyOnSetter(group, "color");
    assert.equal(undoLastOrganize("ws-a").undone, true);
    assert.deepEqual(colorSpy.calls, [], "Undo must not invoke group.color setter on an uncolored group");
    colorSpy.restore();
    assertUncoloredGroup(group);

    // Also verify when organize recolors an uncolored group (rule gains color),
    // Undo strips inline vars back to uncolored without touching group.color.
    prefs.setStringPref(
      CONFIG.RULES_PREF,
      JSON.stringify([{ name: "Uncolored", domains: ["plain.test"], color: "blue" }]),
    );
    await handleOrganizeClick({ now: () => 2000 });
    assert.equal(group.style.getPropertyValue(GROUP_STYLE_PROPS.color), "var(--tab-group-blue)");

    const colorSpy2 = spyOnSetter(group, "color");
    assert.equal(undoLastOrganize("ws-a").undone, true);
    assert.deepEqual(colorSpy2.calls, []);
    colorSpy2.restore();
    assertUncoloredGroup(group);
  });

  it("recreates a fresh group instead of reusing an emptied-but-still-connected doomed group", async (t) => {
    const { env } = setupUndoEnv(t, {
      [CONFIG.AI_ENGINE_PREF]: "off",
      [CONFIG.RULES_PREF]: JSON.stringify([
        { name: "Dev", domains: ["github.com"], color: "blue" },
      ]),
    });

    const doomed = env.addGroup("ws-a", { label: "Stale", color: "orange" });
    const t1 = env.addTab("ws-a", { url: "https://github.com/1", title: "GH1", group: doomed });
    const t2 = env.addTab("ws-a", { url: "https://other.test/2", title: "Other", group: doomed });

    // Simulate Zen 1.27b's 200ms close animation where remove() is deferred.
    const origRemove = doomed.remove.bind(doomed);
    doomed.remove = () => {};

    await handleOrganizeClick({ now: () => 1000 });
    assert.equal(doomed.isConnected, true);
    assert.equal(doomed.querySelector("tab"), null);
    doomed.remove = origRemove;

    const res = undoLastOrganize("ws-a");
    assert.equal(res.undone, true);

    const restored = findGroupByLabel("Stale", "ws-a");
    assert.ok(restored);
    assert.notEqual(restored, doomed);
    assert.equal(doomed.isConnected, false);
    assert.equal(restored.style.getPropertyValue(GROUP_STYLE_PROPS.color), "var(--tab-group-orange)");
    assert.deepEqual(restored.groupContainer.children, [t1, t2]);
  });

  it("does not capture or write back ZEN_UNSET_LABEL placeholder for unnamed groups", async (t) => {
    const { env } = setupUndoEnv(t, { [CONFIG.AI_ENGINE_PREF]: "off" });
    const unnamed = env.addGroup("ws-a", { label: ZEN_UNSET_LABEL, color: "green" });
    const t1 = env.addTab("ws-a", { url: "https://unnamed.test/", title: "U" });
    unnamed.groupContainer.appendChild(t1);
    env.addTab("ws-a", { url: "https://github.com/u", title: "GH" });

    const pre = captureWorkspaceSnapshot("ws-a");
    const groupEntry = pre.items.find((item) => item.kind === "group");
    assert.equal(groupEntry.label, "");

    await handleOrganizeClick({ now: () => 1000 });
    const labelSpy = spyOnSetter(unnamed, "label");
    assert.equal(undoLastOrganize("ws-a").undone, true);
    assert.deepEqual(labelSpy.calls, []);
    labelSpy.restore();

    // If an unnamed group was renamed after organize, Undo clears it to "" rather than \u200B.
    env.addTab("ws-a", { url: "https://github.com/u2", title: "GH2" });
    await handleOrganizeClick({ now: () => 2000 });
    unnamed.label = "TempName";
    const clearSpy = spyOnSetter(unnamed, "label");
    assert.equal(undoLastOrganize("ws-a").undone, true);
    assert.deepEqual(clearSpy.calls, [""]);
    assert.equal(unnamed.getAttribute("label"), null);
    clearSpy.restore();
  });

  it("preserves the undo snapshot when tabsContainer is temporarily unavailable", async (t) => {
    const { env } = setupUndoEnv(t, { [CONFIG.AI_ENGINE_PREF]: "off" });
    const devTab = env.addTab("ws-a", { url: "https://github.com/nc", title: "NC" });

    await handleOrganizeClick({ now: () => 1000 });
    const wsEl = env.getWorkspace("ws-a");
    const origContainer = wsEl.tabsContainer;
    wsEl.tabsContainer = null;

    assert.deepEqual(undoLastOrganize("ws-a"), { undone: false, reason: "no-container" });

    wsEl.tabsContainer = origContainer;
    assert.equal(hasUndoSnapshot("ws-a"), true);
    assertDevUndone(env, "ws-a", devTab);
  });

  it("re-collapses and persists a collapsed group even when a new tab was opened inside it after organize", async (t) => {
    const { env, prefs } = setupUndoEnv(t, {
      [CONFIG.AI_ENGINE_PREF]: "off",
      [CONFIG.COLLAPSED_GROUPS_PREF]: JSON.stringify([]),
    });
    const docsGroup = env.addGroup("ws-a", { label: "Docs", color: "purple", collapsed: true });
    env.addTab("ws-a", { url: "https://developer.mozilla.org/a", title: "MDN", group: docsGroup });
    env.addTab("ws-a", { url: "https://github.com/a", title: "GH" });

    await handleOrganizeClick({ now: () => 1000 });
    const openedAfter = env.addTab("ws-a", { url: "https://new.test/", title: "NewInDocs", group: docsGroup });

    assert.equal(undoLastOrganize("ws-a").undone, true);
    assert.equal(docsGroup.hasAttribute(COLLAPSED_ATTR), true);
    assert.equal(openedAfter.getAttribute(ARIA_HIDDEN_ATTR), "true");
    assert.deepEqual(JSON.parse(prefs.getStringPref(CONFIG.COLLAPSED_GROUPS_PREF)), ["Docs"]);
  });
});

describe("undo shortcut and context menus", () => {
  it("matches Ctrl+Alt+Z and macOS Cmd+Option+Z while rejecting Shift, repeat, and editable targets", async (t) => {
    const { env } = setupUndoEnv(t, { [CONFIG.AI_ENGINE_PREF]: "off" });

    assert.equal(isUndoShortcutEvent({ ctrlKey: true, altKey: true, shiftKey: false, metaKey: false, key: "z", code: "KeyZ" }), true);
    assert.equal(isUndoShortcutEvent({ ctrlKey: false, altKey: true, shiftKey: false, metaKey: true, key: "\u03a9", code: "KeyZ" }), true);
    assert.equal(isUndoShortcutEvent({ ctrlKey: true, altKey: false, shiftKey: true, metaKey: false, key: "Z", code: "KeyZ" }), false);
    assert.equal(isUndoShortcutEvent({ ctrlKey: true, altKey: true, shiftKey: false, metaKey: false, key: "z", code: "KeyZ", repeat: true }), false);
    assert.equal(isUndoShortcutEvent({ ctrlKey: true, altKey: true, shiftKey: false, metaKey: false, key: "z", code: "KeyZ", defaultPrevented: true }), false);
    assert.equal(isUndoShortcutEvent({ ctrlKey: true, altKey: true, shiftKey: false, metaKey: false, key: "y", code: "KeyZ" }), false);
    assert.equal(
      isUndoShortcutEvent({
        ctrlKey: true,
        altKey: true,
        shiftKey: false,
        metaKey: false,
        key: "\u017c",
        code: "KeyZ",
        getModifierState: (m) => m === "AltGraph",
      }),
      false,
    );
    assert.equal(
      isUndoShortcutEvent({
        ctrlKey: false,
        altKey: true,
        shiftKey: false,
        metaKey: true,
        key: "\u03a9",
        code: "KeyZ",
        getModifierState: (m) => m === "AltGraph",
      }),
      true,
    );

    // Attach listener store to window and capture listener options.
    const winListeners = new Map();
    const addedOpts = [];
    const removedOpts = [];
    env.window.addEventListener = (type, fn, opts) => {
      addedOpts.push({ type, opts });
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    };
    env.window.removeEventListener = (type, fn, opts) => {
      removedOpts.push({ type, opts });
      const list = winListeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    };
    const dispatchKey = (evt) => {
      for (const fn of [...(winListeners.get("keydown") || [])]) fn(evt);
    };
    setupUndoShortcut();
    assert.deepEqual(addedOpts[0], {
      type: "keydown",
      opts: { capture: false, mozSystemGroup: true },
    });

    // No snapshot -> must NOT call preventDefault().
    let prevented = false;
    dispatchKey({
      ctrlKey: true,
      altKey: true,
      shiftKey: false,
      metaKey: false,
      key: "z",
      code: "KeyZ",
      preventDefault: () => { prevented = true; },
    });
    assert.equal(prevented, false);

    const devTab = env.addTab("ws-a", { url: "https://github.com/s", title: "Shortcut" });
    await handleOrganizeClick({ now: () => 1000 });
    assert.ok(findGroupByLabel("Dev", "ws-a"));

    const assertShortcutIgnored = (target, label) => {
      let blocked = false;
      dispatchKey({
        ctrlKey: true,
        altKey: true,
        metaKey: false,
        shiftKey: false,
        key: "z",
        code: "KeyZ",
        target,
        preventDefault: () => { blocked = true; },
      });
      assert.equal(blocked, false, `should ignore ${label}`);
    };

    // Ignore editable elements (<input>, <textarea>, <select>, <html:input>, searchbox, combobox, roles).
    for (const tag of ["input", "textarea", "select", "html:input", "searchbox", "combobox"]) {
      assertShortcutIgnored(env.document.createElement(tag), tag);
    }
    for (const role of ["textbox", "searchbox", "combobox"]) {
      const el = env.document.createElement("div");
      el.setAttribute("role", role);
      assertShortcutIgnored(el, `role=${role}`);
    }

    // Ignore nested shadow roots (moz-input-text), subdocuments (iframe), and Services.focus.focusedElement.
    const innerInput = env.document.createElement("input");
    const innerHost = env.document.createElement("moz-input-text");
    innerHost.shadowRoot = { activeElement: innerInput };
    const outerFrame = env.document.createElement("iframe");
    outerFrame.contentDocument = { activeElement: innerHost };
    const prevActive = env.document.activeElement;
    env.document.activeElement = outerFrame;
    let nestedPrevented = false;
    dispatchKey({
      ctrlKey: true,
      altKey: true,
      metaKey: false,
      shiftKey: false,
      key: "z",
      code: "KeyZ",
      target: env.document.documentElement,
      preventDefault: () => { nestedPrevented = true; },
    });
    assert.equal(nestedPrevented, false);

    // Ignore remote/local <browser> web content focus across all focus sources.
    const browserEl = env.document.createElement("browser");
    assertShortcutIgnored(browserEl, "event.target=<browser>");

    env.document.activeElement = browserEl;
    let browserActivePrevented = false;
    dispatchKey({
      ctrlKey: true,
      altKey: true,
      metaKey: false,
      shiftKey: false,
      key: "z",
      code: "KeyZ",
      target: env.document.documentElement,
      preventDefault: () => { browserActivePrevented = true; },
    });
    assert.equal(browserActivePrevented, false);
    env.document.activeElement = prevActive;

    globalThis.Services.focus = { focusedElement: browserEl };
    let browserSvcPrevented = false;
    dispatchKey({
      ctrlKey: true,
      altKey: true,
      metaKey: false,
      shiftKey: false,
      key: "z",
      code: "KeyZ",
      target: env.document.documentElement,
      preventDefault: () => { browserSvcPrevented = true; },
    });
    assert.equal(browserSvcPrevented, false);
    delete globalThis.Services.focus;

    const browserChild = env.document.createElement("div");
    browserChild.setAttribute("contenteditable", "false");
    browserEl.appendChild(browserChild);
    assertShortcutIgnored(browserChild, "descendant inside <browser>");

    let browserPathPrevented = false;
    dispatchKey({
      ctrlKey: true,
      altKey: true,
      metaKey: false,
      shiftKey: false,
      key: "z",
      code: "KeyZ",
      target: env.document.documentElement,
      composedPath: () => [env.document.createElement("span"), browserEl, env.document.documentElement],
      preventDefault: () => { browserPathPrevented = true; },
    });
    assert.equal(browserPathPrevented, false);

    // Cycle guard in shadowRoot chain must terminate and still detect Services.focus.focusedElement.
    const cyclic = env.document.createElement("div");
    cyclic.shadowRoot = { activeElement: cyclic };
    env.document.activeElement = cyclic;
    globalThis.Services.focus = { focusedElement: innerInput };
    let focusSvcPrevented = false;
    dispatchKey({
      ctrlKey: true,
      altKey: true,
      metaKey: false,
      shiftKey: false,
      key: "z",
      code: "KeyZ",
      target: env.document.documentElement,
      preventDefault: () => { focusSvcPrevented = true; },
    });
    assert.equal(focusSvcPrevented, false);
    delete globalThis.Services.focus;
    env.document.activeElement = prevActive;

    const editableParent = env.document.createElement("div");
    editableParent.setAttribute("contenteditable", "true");
    const editableChild = env.document.createElement("span");
    editableParent.appendChild(editableChild);
    let editablePrevented = false;
    dispatchKey({
      ctrlKey: true,
      altKey: true,
      metaKey: false,
      shiftKey: false,
      key: "z",
      code: "KeyZ",
      target: editableChild,
      preventDefault: () => { editablePrevented = true; },
    });
    assert.equal(editablePrevented, false);
    assert.equal(hasUndoSnapshot("ws-a"), true);

    // Explicit contenteditable="false" inside contenteditable="true" is NOT editable.
    const nonEditableChild = env.document.createElement("span");
    nonEditableChild.setAttribute("contenteditable", "false");
    editableParent.appendChild(nonEditableChild);
    let undoPrevented = false;
    dispatchKey({
      ctrlKey: false,
      altKey: true,
      metaKey: true,
      shiftKey: false,
      key: "\u03a9",
      code: "KeyZ",
      target: nonEditableChild,
      preventDefault: () => { undoPrevented = true; },
    });
    assert.equal(undoPrevented, true);
    assert.equal(findGroupByLabel("Dev", "ws-a"), null);
    assert.equal(devTab.parentNode, env.getWorkspace("ws-a").tabsContainer);

    clearUndoSnapshot("ws-a");
    teardownUndoShortcut();
    assert.equal((winListeners.get("keydown") || []).length, 0);
    assert.deepEqual(removedOpts[0], {
      type: "keydown",
      opts: { capture: false, mozSystemGroup: true },
    });
  });

  it("wires toolbar and tab context menus cleanly without putting Undo in the separator", async (t) => {
    const { env } = setupUndoEnv(t, { [CONFIG.AI_ENGINE_PREF]: "off" });

    const toolbarMenu = createMenuPopup(env, "toolbar-context-menu");
    const tabMenu = createMenuPopup(env, "tabContextMenu");

    setupTabGroupContextMenu();
    setupTabContextMenu();

    const wandBtn = env.getWandButton("ws-a");
    const sep = env.getWorkspace("ws-a").querySelector(".pinned-tabs-container-separator");
    assert.equal(sep.querySelector("#zao-undo-organize-menuitem"), null);
    assert.equal(sep.querySelector("#zao-undo-organize-tab-menuitem"), null);

    const toolbarUndo = toolbarMenu.querySelector("#zao-undo-organize-menuitem");
    const toolbarSep = toolbarMenu.querySelector("#zen-tab-wand-dissolve-separator");
    const tabUndo = tabMenu.querySelector("#zao-undo-organize-tab-menuitem");
    assert.ok(toolbarUndo);
    assert.ok(toolbarSep);
    assert.ok(tabUndo);

    // No snapshot yet -> hidden on wand button and tab menu.
    env.document.dispatchEvent({ type: "contextmenu", target: wandBtn });
    toolbarMenu.dispatchEvent({ type: POPUP_SHOWING_EVENT, target: toolbarMenu });
    assert.equal(toolbarUndo.hidden, true);
    assert.equal(toolbarSep.hidden, true);

    const blankTab = env.addTab("ws-a", { url: "about:blank", title: "New Tab" });
    env.window.TabContextMenu = { contextTab: blankTab };
    tabMenu.dispatchEvent({ type: POPUP_SHOWING_EVENT, target: tabMenu });
    assert.equal(tabUndo.hidden, true);

    // Organize creates snapshot.
    const devTab = env.addTab("ws-a", { url: "https://github.com/ctx", title: "Ctx" });
    await handleOrganizeClick({ now: () => 1000 });
    assert.ok(findGroupByLabel("Dev", "ws-a"));

    // Toolbar context menu shows Undo + separator on wand button.
    toolbarMenu.dispatchEvent({ type: "popuphidden", target: toolbarMenu });
    env.document.dispatchEvent({ type: "contextmenu", target: wandBtn });
    toolbarMenu.dispatchEvent({ type: POPUP_SHOWING_EVENT, target: toolbarMenu });
    assert.equal(toolbarUndo.hidden, false);
    assert.equal(toolbarSep.hidden, false);

    // Tab context menu shows Undo even on about:blank.
    tabMenu.dispatchEvent({ type: POPUP_SHOWING_EVENT, target: tabMenu });
    assert.equal(tabUndo.hidden, false);

    // Clicking tab context menu Undo restores layout.
    tabUndo.dispatchEvent({ type: "command", target: tabUndo });
    assert.equal(findGroupByLabel("Dev", "ws-a"), null);
    assert.equal(devTab.parentNode, env.getWorkspace("ws-a").tabsContainer);

    // Re-organize and verify toolbar Undo click works even if popuphidden fires before command.
    await handleOrganizeClick({ now: () => 2000 });
    assert.equal(getWorkspaceFolderGroups("ws-a").length, 1);
    env.document.dispatchEvent({ type: "contextmenu", target: wandBtn });
    toolbarMenu.dispatchEvent({ type: POPUP_SHOWING_EVENT, target: toolbarMenu });
    assert.equal(toolbarUndo.hidden, false);
    env.gZenWorkspaces.switchWorkspace("ws-b");
    toolbarMenu.dispatchEvent({ type: "popuphidden", target: toolbarMenu });
    toolbarUndo.dispatchEvent({ type: "command", target: toolbarUndo });
    assert.equal(getWorkspaceFolderGroups("ws-a").length, 0);
    env.gZenWorkspaces.switchWorkspace("ws-a");

    // Teardown removes both undo items.
    teardownTabGroupContextMenu();
    teardownTabContextMenu();
    assert.equal(toolbarMenu.querySelector("#zao-undo-organize-menuitem"), null);
    assert.equal(tabMenu.querySelector("#zao-undo-organize-tab-menuitem"), null);
  });

  it("dissolveTabGroup keeps groups holding non-eligible tabs and removes truly empty groups", (t) => {
    const { env } = setupUndoEnv(t, { [CONFIG.AI_ENGINE_PREF]: "off" });
    const toolbarMenu = createMenuPopup(env, "toolbar-context-menu");
    setupTabGroupContextMenu();

    const dissolveItem = toolbarMenu.querySelector("#zen-tab-wand-dissolve-group");
    const pinnedGroup = env.addGroup("ws-a", { label: "PinnedOnly" });
    env.addTab("ws-a", { url: "https://pinned.test/", title: "Pin", pinned: true, group: pinnedGroup });

    env.document.dispatchEvent({ type: "contextmenu", target: pinnedGroup });
    toolbarMenu.dispatchEvent({ type: POPUP_SHOWING_EVENT, target: toolbarMenu });
    dissolveItem.dispatchEvent({ type: "command", target: dissolveItem });
    assert.equal(pinnedGroup.isConnected, true);

    const emptyGroup = env.addGroup("ws-a", { label: "TrulyEmpty" });
    env.document.dispatchEvent({ type: "contextmenu", target: emptyGroup });
    toolbarMenu.dispatchEvent({ type: POPUP_SHOWING_EVENT, target: toolbarMenu });
    dissolveItem.dispatchEvent({ type: "command", target: dissolveItem });
    assert.equal(emptyGroup.isConnected, false);
  });
});

describe("tabs skipped or excluded in a preview stay in place", () => {
  const HOSTS = ["keep.test", "excluded.test", "skipped.test", "loose.test"];

  // Unruled groups (one collapsed) whose tabs the AI, or the user, leaves out.
  const runFreshLike = async (t, newGroupBehavior, review) => {
    const { env } = setupUndoEnv(t, { [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: newGroupBehavior });
    const stash = env.addGroup("ws-a", { label: "Stash", collapsed: true });
    const mixed = env.addGroup("ws-a", { label: "Mixed" });
    const [keep, excluded, skipped, loose] = HOSTS.map((host, i) =>
      env.addTab("ws-a", { url: `https://${host}/`, title: host, group: [mixed, stash, stash, null][i] }),
    );
    // The AI sorts every tab but skipped.test.
    stubOllamaFetch(async (_url, opts) => {
      const prompt = JSON.parse(opts.body).prompt;
      const names = {};
      for (const [, index, host] of prompt.matchAll(/^\s*(\d+)\D.*?((?:keep|excluded|skipped|loose)\.test)/gm)) {
        names[index] = host === "skipped.test" ? "skipped" : "Cooking";
      }
      return { ok: true, json: async () => ({ response: JSON.stringify(names) }) };
    });

    let dialog = null;
    stubModalDialogs(env, (el) => { dialog = el; });

    const run = handleOrganizeClick({ now: () => 1000 });
    if (review) {
      for (let i = 0; !dialog; i++) {
        assert.ok(i < 500, "preview dialog never opened");
        await new Promise((r) => setTimeout(r, 0));
      }
      review(dialog);
      dialog.querySelector(".zao-preview-btn-apply").dispatchEvent({ type: "click", preventDefault() {}, stopPropagation() {} });
    }
    await run;
    return { env, stash, mixed, keep, excluded, skipped, loose };
  };

  it("Preview Only leaves them in their collapsed group, and Undo restores the moved ones", async (t) => {
    const { env, stash, mixed, keep, excluded, skipped, loose } = await runFreshLike(t, "identify-only", (dialog) => {
      dialog
        .querySelectorAll("[data-pm-toggle-domain]")
        .find((el) => el.getAttribute("data-pm-toggle-domain") === "excluded.test")
        .dispatchEvent({ type: "click", preventDefault() {}, stopPropagation() {} });
    });
    const cooking = findGroupByLabel("Cooking", "ws-a");
    assert.equal(cooking.contains(keep), true);
    assert.equal(cooking.contains(loose), true);
    assert.equal(stash.contains(excluded), true);
    assert.equal(stash.contains(skipped), true);
    assert.equal(stash.hasAttribute(COLLAPSED_ATTR), true);
    assert.equal(mixed.isConnected, false, "the emptied group is still removed");

    assert.equal(undoLastOrganize("ws-a").undone, true);
    assert.equal(findGroupByLabel("Mixed", "ws-a").contains(keep), true);
    assert.equal(stash.contains(excluded), true);
    assert.equal(stash.contains(skipped), true);
    assert.equal(loose.parentNode, env.getWorkspace("ws-a").tabsContainer);
  });

  it("Fresh Rebuild, which has no preview, still ungroups AI-skipped tabs", async (t) => {
    const { env, skipped } = await runFreshLike(t, "fresh-categories");
    assert.equal(skipped.parentNode, env.getWorkspace("ws-a").tabsContainer);
  });
});
