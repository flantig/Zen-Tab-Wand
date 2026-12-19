import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { CONFIG } from "../modules/config.mjs";
import { TAB_GROUP_TAG, COLLAPSED_ATTR } from "../modules/tabs.mjs";
import { findGroupByLabel, applyGroupColor, getWorkspaceFolderGroups } from "../modules/groups.mjs";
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
import { createFakeZenEnv } from "./helpers/fake-gbrowser.mjs";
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
    assert.equal(docsGroup.color, "");
    assert.equal(docsGroup.hasAttribute(COLLAPSED_ATTR), true);
    assert.equal(devGroup.color, "green");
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

    // Put a conflicting rule for "Stale" so TabGroupCreate would clobber color if unguarded.
    prefs.setStringPref(
      CONFIG.RULES_PREF,
      JSON.stringify([{ name: "Stale", domains: ["x.test"], color: "red" }]),
    );

    const res = undoLastOrganize("ws-a");
    assert.equal(res.undone, true);
    assert.equal(sawUndoInProgress, true);
    assert.equal(isUndoInProgress(), false);

    // Let any deferred setTimeout(..., 0) from TabGroupCreate flush (must be none).
    await new Promise((resolve) => setTimeout(resolve, 10));

    const recreated = findGroupByLabel("Stale", "ws-a");
    assert.ok(recreated);
    assert.equal(recreated.color, "orange");
    assert.equal(recreated.hasAttribute(COLLAPSED_ATTR), true);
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
    const tempTab = env.addTab("ws-a", { url: "https://temp.test/", title: "Temp" });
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

    await handleOrganizeClick({ now: () => 1000 });
    assert.equal(findGroupByLabel("SplitOnly", "ws-a"), null);
    assert.equal(split.parentNode, env.getWorkspace("ws-a").tabsContainer);

    const res = undoLastOrganize("ws-a");
    assert.equal(res.undone, true);

    const recreated = findGroupByLabel("SplitOnly", "ws-a");
    assert.ok(recreated);
    assert.equal(recreated.color, "cyan");
    assert.equal(split.parentNode, recreated.groupContainer);
    assert.equal(st1.parentNode, split.groupContainer);
    assert.equal(st2.parentNode, split.groupContainer);
    assert.equal(glanceTab.parentNode, content);

    const topChildren = env.getWorkspace("ws-a").tabsContainer.children;
    assert.equal(topChildren[0], emptyTab);
    assert.equal(topChildren[1], pinnedTab);
    assert.equal(topChildren[2], essentialTab);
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
    env.addTab("ws-a", { url: "https://wait.test/", title: "Wait" });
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

    // Attach listener store to window so setupUndoShortcut attaches to window.
    const winListeners = new Map();
    env.window.addEventListener = (type, fn) => {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    };
    env.window.removeEventListener = (type, fn) => {
      const list = winListeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    };
    const dispatchKey = (evt) => {
      for (const fn of [...(winListeners.get("keydown") || [])]) fn(evt);
    };
    setupUndoShortcut();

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

    // Ignore editable elements (<input>, <textarea>, <select>, <html:input>, contenteditable).
    for (const tag of ["input", "textarea", "select", "html:input"]) {
      const el = env.document.createElement(tag);
      let blocked = false;
      dispatchKey({
        ctrlKey: true,
        altKey: true,
        metaKey: false,
        shiftKey: false,
        key: "z",
        code: "KeyZ",
        target: el,
        preventDefault: () => { blocked = true; },
      });
      assert.equal(blocked, false, `should ignore ${tag}`);
    }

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
  });

  it("wires toolbar and tab context menus cleanly without putting Undo in the separator", async (t) => {
    const { env } = setupUndoEnv(t, { [CONFIG.AI_ENGINE_PREF]: "off" });

    const toolbarMenu = env.document.createXULElement("menupopup");
    toolbarMenu.id = "toolbar-context-menu";
    env.document.documentElement.appendChild(toolbarMenu);

    const tabMenu = env.document.createXULElement("menupopup");
    tabMenu.id = "tabContextMenu";
    env.document.documentElement.appendChild(tabMenu);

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

    // Re-organize and verify toolbar Undo click works too.
    await handleOrganizeClick({ now: () => 2000 });
    assert.equal(getWorkspaceFolderGroups("ws-a").length, 1);
    env.document.dispatchEvent({ type: "contextmenu", target: wandBtn });
    toolbarMenu.dispatchEvent({ type: POPUP_SHOWING_EVENT, target: toolbarMenu });
    assert.equal(toolbarUndo.hidden, false);
    toolbarUndo.dispatchEvent({ type: "command", target: toolbarUndo });
    assert.equal(getWorkspaceFolderGroups("ws-a").length, 0);

    // Teardown removes both undo items.
    teardownTabGroupContextMenu();
    teardownTabContextMenu();
    assert.equal(toolbarMenu.querySelector("#zao-undo-organize-menuitem"), null);
    assert.equal(tabMenu.querySelector("#zao-undo-organize-tab-menuitem"), null);
  });
});
