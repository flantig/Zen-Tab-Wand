import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { CONFIG, DEFAULT_RULES } from "../modules/config.mjs";
import { readRulesPref } from "../modules/rules.mjs";
import {
  TAB_GROUP_TAG,
  WORKSPACE_ID_ATTR,
  getEligibleTabs,
  isInsideSplitView,
  isTabStillEligible,
} from "../modules/tabs.mjs";
import {
  GROUP_STYLE_CLASSES,
  GROUP_STYLE_PROPS,
  NATIVE_TAB_GROUP_COLOR_PROPS,
  consolidateDuplicateGroups,
  dissolveEmptyGroups,
  dissolveStaleGroups,
  findGroupByLabel,
  findSafeInsertAnchor,
  getWorkspaceElement,
  getWorkspaceTabsContainer,
  moveTabsToTop,
  syncAllGroupColors,
} from "../modules/groups.mjs";
import { applyPass1, runPass1 } from "../modules/pass1.mjs";
import { applyPass2 } from "../modules/ai.mjs";
import { BRAINSTORM_REVIEW_POLICY } from "../modules/ai-engine-fields.mjs";
import { handleOrganizeClick } from "../modules/click-handler.mjs";
import { scrollWorkspaceToTop } from "../modules/browser-ui.mjs";
import {
  setupTabGroupContextMenu,
  setupTabGroupCreateHook,
  teardownTabGroupContextMenu,
} from "../modules/browser-hooks.mjs";
import { installMockServices } from "./helpers/mock-prefs.mjs";
import {
  ARIA_HIDDEN_ATTR,
  COLLAPSED_ATTR,
  createDeferred,
  createFakeZenEnv,
  stubModalDialogs,
} from "./helpers/fake-gbrowser.mjs";

const AUTO_ADD_MODE = "auto-add"; // dupe:allow shared new-group-behavior pref value under test
const POPUP_SHOWING_EVENT = "popupshowing"; // dupe:allow DOM event name under test

const setupPass2Env = (t, { workspaces = ["ws-a"], newGroupBehavior = "transient", extraPrefs = {} } = {}) => {
  const { prefs, restore: restorePrefs } = installMockServices({
    [CONFIG.AI_ENGINE_PREF]: "local",
    [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: newGroupBehavior,
    ...extraPrefs,
  });
  t.after(restorePrefs);
  const env = createFakeZenEnv({ workspaces, activeWorkspace: workspaces[0] });
  t.after(env.install());
  return { prefs, env };
};

const makeTabInfo = (tab, id = 0) => {
  const url = tab.linkedBrowser?.currentURI?.spec || "";
  let hostname = "";
  try {
    hostname = new URL(url).hostname.replace(/^www\./, "");
  } catch {}
  return {
    id,
    title: tab.getAttribute("label") || "(untitled)",
    url,
    hostname,
    currentGroup: null,
    _tab: tab,
  };
};

describe("workspace lookup & container-scoped safety", () => {
  it("resolves workspace elements explicitly with getElementById fallback and no wrong-workspace fallback", (t) => {
    const env = createFakeZenEnv({ workspaces: ["ws-a", "ws-b"], activeWorkspace: "ws-b" });
    t.after(env.install());

    assert.equal(getWorkspaceElement("ws-a"), env.getWorkspace("ws-a"));
    assert.equal(getWorkspaceTabsContainer("ws-a"), env.getWorkspace("ws-a").tabsContainer);
    assert.equal(getWorkspaceElement(undefined), env.getWorkspace("ws-b"));
    assert.equal(getWorkspaceElement("ws-missing"), null);
    assert.equal(getWorkspaceTabsContainer("ws-missing"), null);

    // Without workspaceElement(), falls back to document.getElementById(id).
    const origLookup = env.gZenWorkspaces.workspaceElement;
    env.gZenWorkspaces.workspaceElement = undefined;
    assert.equal(getWorkspaceElement("ws-a"), env.getWorkspace("ws-a"));
    assert.equal(getWorkspaceElement("ws-missing"), null);
    env.gZenWorkspaces.workspaceElement = origLookup;
  });

  it("getEligibleTabs(workspaceId) keeps targeting originating workspace after switch and filters ineligible tabs", (t) => {
    const env = createFakeZenEnv({ workspaces: ["ws-a", "ws-b"], activeWorkspace: "ws-a" });
    t.after(env.install());

    const liveA = env.addTab("ws-a", { url: "https://github.com/a", title: "GitHub A" });
    env.addTab("ws-a", { url: "https://github.com/pin", title: "Pinned", pinned: true });
    env.addTab("ws-a", { url: "https://github.com/closing", title: "Closing", closing: true });
    env.addTab("ws-a", { url: "https://github.com/ess", title: "Essential", essential: true });
    env.addTab("ws-a", { url: "https://github.com/empty", title: "Empty", empty: true });
    env.addTab("ws-a", { url: "https://github.com/glance", title: "Glance", glance: true });
    const splitA = env.addSplitView("ws-a");
    env.addTab("ws-a", { url: "https://github.com/split1", title: "Split 1", splitView: splitA });
    env.addTab("ws-a", { url: "https://github.com/split2", title: "Split 2", splitView: splitA });
    env.addTab("ws-b", { url: "https://reddit.com/b", title: "Reddit B" });

    // Simulate user switching to ws-b while loadRules() was awaited.
    env.gZenWorkspaces.switchWorkspace("ws-b");

    const snap = getEligibleTabs("ws-a");
    assert.equal(snap.workspaceId, "ws-a");
    assert.deepEqual(snap.tabs.map((entry) => entry._tab), [liveA]);
  });

  it("findGroupByLabel and dissolveEmptyGroups stay scoped to the requested workspace and skip split views", (t) => {
    const env = createFakeZenEnv({ workspaces: ["ws-a", "ws-b"], activeWorkspace: "ws-b" });
    t.after(env.install());

    const tabA = env.addTab("ws-a", { url: "https://github.com", title: "GH" });
    const groupA = env.addGroup("ws-a", { label: "Dev", tabs: [tabA] });
    const tabB = env.addTab("ws-b", { url: "https://gitlab.com", title: "GL" });
    const groupB = env.addGroup("ws-b", { label: "Dev", tabs: [tabB] });
    const emptyA = env.addGroup("ws-a", { label: "EmptyA" });
    const emptyB = env.addGroup("ws-b", { label: "EmptyB" });
    const emptySplitA = env.addSplitView("ws-a");

    assert.equal(findGroupByLabel("Dev", "ws-a"), groupA);
    assert.equal(findGroupByLabel("Dev", "ws-b"), groupB);
    assert.equal(findGroupByLabel("Missing", "ws-a"), null);

    const removed = dissolveEmptyGroups("ws-a");
    assert.equal(removed, 1);
    assert.equal(emptyA.isConnected, false);
    assert.equal(emptyB.isConnected, true);
    assert.equal(emptySplitA.isConnected, true);
  });

  it("findSafeInsertAnchor returns a direct non-group child even when all tabs are grouped and guards empty containers", (t) => {
    const { restore: restorePrefs } = installMockServices();
    t.after(restorePrefs);
    const env = createFakeZenEnv({ workspaces: ["ws-a"], activeWorkspace: "ws-a" });
    t.after(env.install());

    const tab1 = env.addTab("ws-a", { url: "https://a.test", title: "A" });
    const groupA = env.addGroup("ws-a", { label: "All", tabs: [tab1] });
    const anchor = findSafeInsertAnchor("ws-a", tab1);

    assert.ok(anchor);
    assert.equal(anchor.parentNode, env.getWorkspace("ws-a").tabsContainer);
    assert.equal(anchor.id, "tabbrowser-arrowscrollbox-periphery");

    const tab2 = env.addTab("ws-a", { url: "https://b.test", title: "B" });
    // Pass 1 must not throw TypeError and must place the new group at top level.
    const plan = runPass1([makeTabInfo(tab2)], [{ name: "New", domains: ["b.test"] }]);
    const res = applyPass1(plan.byGroup, "ws-a", [{ name: "New", domains: ["b.test"] }]);
    assert.equal(res.createdGroups, 1);
    assert.equal(groupA.querySelectorAll(TAB_GROUP_TAG).length, 0);

    // Completely empty container returns null and applyPass1 reports an error without throwing.
    const emptyEnv = createFakeZenEnv({
      workspaces: ["ws-empty"],
      activeWorkspace: "ws-empty",
      includePeriphery: false,
    });
    const restoreEmpty = emptyEnv.install();
    t.after(restoreEmpty);
    assert.equal(findSafeInsertAnchor("ws-empty"), null);
    const otherTab = env.addTab("ws-a", { url: "https://c.test", title: "C" });
    otherTab.setAttribute(WORKSPACE_ID_ATTR, "ws-empty");
    const errRes = applyPass1(
      new Map([["EmptyGroup", [makeTabInfo(otherTab)]]]),
      "ws-empty",
      [{ name: "EmptyGroup", domains: ["c.test"] }],
    );
    assert.equal(errRes.createdGroups, 0);
    assert.equal(errRes.errors.length, 1);
  });
});

describe("pre-commit re-validation, rule patches, collapsed & split-view safety", () => {
  it("skips closed, pinned, moved, and navigated tabs and does not leak them into saved rules", (t) => {
    const { prefs, env } = setupPass2Env(t, {
      workspaces: ["ws-a", "ws-b"],
      newGroupBehavior: AUTO_ADD_MODE,
      extraPrefs: {
        [CONFIG.RULES_PREF]: JSON.stringify([
          { name: "Dev", domains: ["github.com"], titleTerms: [] },
        ]),
      },
    });

    const devTab = env.addTab("ws-a", { url: "https://github.com/org", title: "Org" });
    env.addGroup("ws-a", { label: "Dev", tabs: [devTab] });

    const closedTab = env.addTab("ws-a", { url: "https://closed.test/1", title: "Closed" });
    const pinnedTab = env.addTab("ws-a", { url: "https://pinned.test/1", title: "Pinned" });
    const movedTab = env.addTab("ws-a", { url: "https://moved.test/1", title: "Moved" });
    const navTab = env.addTab("ws-a", { url: "https://orig.test/1", title: "Nav" });
    const sameHostTab = env.addTab("ws-a", { url: "https://keep.test/page1", title: "Keep" });

    const assignedToExisting = [
      { tabInfo: makeTabInfo(closedTab, 0), groupName: "Dev", similarity: 0.9 },
      { tabInfo: makeTabInfo(pinnedTab, 1), groupName: "Dev", similarity: 0.9 },
      { tabInfo: makeTabInfo(movedTab, 2), groupName: "Dev", similarity: 0.9 },
      { tabInfo: makeTabInfo(navTab, 3), groupName: "Dev", similarity: 0.9 },
      { tabInfo: makeTabInfo(sameHostTab, 4), groupName: "Dev", similarity: 0.9 },
    ];

    const cClosed = env.addTab("ws-a", { url: "https://leaked-closed.test/", title: "Leak" });
    const cLive = env.addTab("ws-a", { url: "https://surviving.test/", title: "Survive" });
    const newGroups = [
      { name: "Research", tabs: [makeTabInfo(cClosed, 5), makeTabInfo(cLive, 6)] },
    ];

    // Mutate state mid-flight before applyPass2 runs.
    closedTab.close();
    pinnedTab.pinned = true;
    movedTab.moveToWorkspace("ws-b");
    navTab.navigate("https://bank.example/login");
    sameHostTab.navigate("https://keep.test/page2");
    cClosed.close();

    assert.equal(isTabStillEligible(closedTab, "ws-a", "https://closed.test/1"), false);
    assert.equal(isTabStillEligible(sameHostTab, "ws-a", "https://keep.test/page1"), true);

    const staleRules = readRulesPref();
    const res = applyPass2({ assignedToExisting, newGroups, skipped: [] }, "ws-a", staleRules);
    assert.equal(res.movedToExisting, 1);
    assert.equal(res.rulesGrown, 1);
    assert.equal(res.newGroupsCreated, 1);
    assert.equal(res.newRulesCreated, 1);

    const saved = readRulesPref({ keepIncomplete: true });
    const devRule = saved.find((r) => r.name === "Dev");
    assert.deepEqual(devRule.domains, ["github.com", "keep.test"]);

    const researchRule = saved.find((r) => r.name === "Research");
    assert.deepEqual(researchRule.domains, ["surviving.test"]);
    assert.ok(prefs.prefHasUserValue(CONFIG.RULES_PREF));
  });

  it("preserves mid-flight Settings edits and incomplete draft rows and never mutates DEFAULT_RULES", (t) => {
    const defaultSnapshot = JSON.stringify(DEFAULT_RULES);
    const { prefs, env } = setupPass2Env(t, { newGroupBehavior: AUTO_ADD_MODE });

    // First run with unset RULES_PREF using DEFAULT_RULES directly.
    const t1 = env.addTab("ws-a", { url: "https://newsite.test/", title: "New Site" });
    applyPass2(
      { assignedToExisting: [], newGroups: [{ name: "NewSite", tabs: [makeTabInfo(t1)] }], skipped: [] },
      "ws-a",
      DEFAULT_RULES,
    );
    assert.equal(JSON.stringify(DEFAULT_RULES), defaultSnapshot);

    // Seed pref with a rule, then simulate mid-flight Settings edit + draft row.
    const initialPref = [
      { name: "Dev", domains: ["github.com"], titleTerms: [] },
    ];
    prefs.setStringPref(CONFIG.RULES_PREF, JSON.stringify(initialPref));
    const staleLoaded = readRulesPref();

    const devTab = env.addTab("ws-a", { url: "https://github.com/a", title: "GH" });
    env.addGroup("ws-a", { label: "Dev", tabs: [devTab] });
    const addTab = env.addTab("ws-a", { url: "https://docs.rs/tokio", title: "Tokio" });

    // User edits Settings mid-flight: adds "rust-lang.org" and leaves a blank draft row.
    prefs.setStringPref(
      CONFIG.RULES_PREF,
      JSON.stringify([
        { name: "Dev", domains: ["github.com", "rust-lang.org"], titleTerms: [] },
        { name: "Draft Rule", domains: [], titleTerms: [] },
        { name: "", domains: [], titleTerms: [] },
      ]),
    );

    applyPass2(
      {
        assignedToExisting: [{ tabInfo: makeTabInfo(addTab), groupName: "Dev", similarity: 0.9 }],
        newGroups: [],
        skipped: [],
      },
      "ws-a",
      staleLoaded,
    );

    const merged = readRulesPref({ keepIncomplete: true });
    assert.deepEqual(merged[0].domains, ["github.com", "rust-lang.org", "docs.rs"]);
    assert.equal(merged.some((r) => r.name === "Draft Rule"), true);
    assert.equal(merged.some((r) => r.name === ""), true);
    assert.deepEqual(staleLoaded[0].domains, ["github.com"]);
  });

  it("merges into a group created mid-flight instead of creating a duplicate", (t) => {
    const { env } = setupPass2Env(t, { workspaces: ["ws-a", "ws-b"] });

    // User created "Reading" in ws-a mid-flight; ws-b also has a "Reading" group.
    const existingA = env.addGroup("ws-a", { label: "Reading" });
    const existingB = env.addGroup("ws-b", { label: "Reading" });
    const t1 = env.addTab("ws-a", { url: "https://blog.test/1", title: "Blog 1" });
    const t2 = env.addTab("ws-a", { url: "https://blog.test/2", title: "Blog 2" });

    const res = applyPass2(
      {
        assignedToExisting: [],
        newGroups: [{ name: "Reading", tabs: [makeTabInfo(t1, 0), makeTabInfo(t2, 1)] }],
        skipped: [],
      },
      "ws-a",
      [],
    );

    assert.equal(res.newGroupsCreated, 0);
    assert.equal(res.movedToExisting, 2);
    assert.equal(env.getWorkspace("ws-a").querySelectorAll('tab-group[label="Reading"]').length, 1);
    assert.equal(existingA.tabs.length, 2);
    assert.equal(existingB.tabs.length, 0);
  });

  it("keeps a collapsed group collapsed after multiple applyPass2 assignments", (t) => {
    const { env } = setupPass2Env(t);

    const seed = env.addTab("ws-a", { url: "https://github.com/seed", title: "Seed" });
    const collapsedGroup = env.addGroup("ws-a", {
      label: "Dev",
      collapsed: true,
      tabs: [seed],
    });
    const t1 = env.addTab("ws-a", { url: "https://one.dev/", title: "One" });
    const t2 = env.addTab("ws-a", { url: "https://two.dev/", title: "Two" });

    const res = applyPass2(
      {
        assignedToExisting: [
          { tabInfo: makeTabInfo(t1, 0), groupName: "Dev", similarity: 0.9 },
          { tabInfo: makeTabInfo(t2, 1), groupName: "Dev", similarity: 0.9 },
        ],
        newGroups: [],
        skipped: [],
      },
      "ws-a",
      [{ name: "Dev", domains: ["github.com"] }],
    );

    assert.equal(res.movedToExisting, 2);
    assert.equal(collapsedGroup.collapsed, true);
    assert.equal(collapsedGroup.hasAttribute(COLLAPSED_ATTR), true);
    assert.equal(t1.getAttribute(ARIA_HIDDEN_ATTR), "true");
    assert.equal(t2.getAttribute(ARIA_HIDDEN_ATTR), "true");
  });

  it("never breaks split views in applyPass2, dissolveStaleGroups, consolidateDuplicateGroups, or moveTabsToTop", (t) => {
    const { env } = setupPass2Env(t);

    const devSeed = env.addTab("ws-a", { url: "https://github.com", title: "GH" });
    const devGroup = env.addGroup("ws-a", { label: "Dev", tabs: [devSeed] });

    // Stale group containing a nested split view.
    const staleGroup = env.addGroup("ws-a", { label: "OldStale" });
    const staleSplit = env.addSplitView("ws-a", [], { group: staleGroup });
    const s1 = env.addTab("ws-a", { url: "https://split1.test/", title: "S1", splitView: staleSplit });
    const s2 = env.addTab("ws-a", { url: "https://split2.test/", title: "S2", splitView: staleSplit });

    assert.equal(isInsideSplitView(s1), true);
    assert.equal(moveTabsToTop([s1], "ws-a"), 0);
    assert.equal(s1.parentNode, staleSplit.groupContainer);

    // applyPass2 refuses to pull a split-view tab out of its split view.
    const ap2 = applyPass2(
      {
        assignedToExisting: [{ tabInfo: makeTabInfo(s1), groupName: "Dev", similarity: 0.99 }],
        newGroups: [],
        skipped: [],
      },
      "ws-a",
      [{ name: "Dev", domains: ["github.com"] }],
    );
    assert.equal(ap2.movedToExisting, 0);
    assert.equal(s1.parentNode, staleSplit.groupContainer);

    // dissolveStaleGroups moves the split view out intact as one unit.
    const dissolved = dissolveStaleGroups("ws-a", [{ name: "Dev", domains: ["github.com"] }]);
    assert.equal(dissolved.dissolved, 1);
    assert.equal(dissolved.ungrouped, 1);
    assert.equal(staleGroup.isConnected, false);
    assert.equal(staleSplit.parentNode, env.getWorkspace("ws-a").tabsContainer);
    assert.equal(s1.parentNode, staleSplit.groupContainer);
    assert.equal(s2.parentNode, staleSplit.groupContainer);

    // consolidateDuplicateGroups moves a nested split view intact into canonical group.
    const dupGroup = env.addGroup("ws-a", { label: "Dev" });
    const dupSplit = env.addSplitView("ws-a", [], { group: dupGroup });
    const ds1 = env.addTab("ws-a", { url: "https://ds1.test/", title: "DS1", splitView: dupSplit });
    const ds2 = env.addTab("ws-a", { url: "https://ds2.test/", title: "DS2", splitView: dupSplit });

    const cons = consolidateDuplicateGroups("ws-a");
    assert.equal(cons.mergedLabels, 1);
    assert.equal(dupGroup.isConnected, false);
    assert.equal(devGroup.contains(dupSplit), true);
    assert.equal(ds1.parentNode, dupSplit.groupContainer);
    assert.equal(ds2.parentNode, dupSplit.groupContainer);
  });

  it("dissolveTabGroup keeps nested split views intact and ignores split-view right-clicks", (t) => {
    const env = createFakeZenEnv({ workspaces: ["ws-a"], activeWorkspace: "ws-a" });
    t.after(env.install());

    const menu = env.document.createXULElement("menupopup");
    menu.id = "toolbar-context-menu";
    env.document.documentElement.appendChild(menu);

    setupTabGroupContextMenu();
    t.after(teardownTabGroupContextMenu);

    const folder = env.addGroup("ws-a", { label: "Work" });
    const split = env.addSplitView("ws-a", [], { group: folder });
    const st1 = env.addTab("ws-a", { url: "https://sp1.test/", title: "SP1", splitView: split });
    const st2 = env.addTab("ws-a", { url: "https://sp2.test/", title: "SP2", splitView: split });
    const plain = env.addTab("ws-a", { url: "https://plain.test/", title: "Plain", group: folder });

    // Right-clicking a tab inside a nested split view targets the enclosing folder group.
    env.document.dispatchEvent({ type: "contextmenu", target: st1 });
    menu.dispatchEvent({ type: POPUP_SHOWING_EVENT, target: menu });
    const dissolveItem = menu.querySelector("#zen-tab-wand-dissolve-group");
    assert.ok(dissolveItem);
    assert.equal(dissolveItem.getAttribute("label"), 'Remove group "Work" (keep tabs)');

    dissolveItem.dispatchEvent({ type: "command", target: dissolveItem });
    assert.equal(plain.parentNode, env.getWorkspace("ws-a").tabsContainer);
    assert.equal(split.parentNode, env.getWorkspace("ws-a").tabsContainer);
    assert.equal(st1.parentNode, split.groupContainer);
    assert.equal(st2.parentNode, split.groupContainer);

    // Right-clicking a standalone split view must not offer "Remove group (keep tabs)".
    const soloSplit = env.addSplitView("ws-a");
    env.addTab("ws-a", { url: "https://solo1.test/", title: "Solo1", splitView: soloSplit });
    menu.dispatchEvent({ type: "popuphidden", target: menu });
    env.document.dispatchEvent({ type: "contextmenu", target: soloSplit });
    menu.dispatchEvent({ type: POPUP_SHOWING_EVENT, target: menu });
    assert.equal(dissolveItem.hidden, true);
  });

  it("leaves nested Zen Glance tabs untouched during dissolveStaleGroups and consolidateDuplicateGroups", (t) => {
    const { env } = setupPass2Env(t);

    // Stale group holding a live tab with a nested Glance preview inside .tab-content.
    const staleGroup = env.addGroup("ws-a", { label: "StaleGlance" });
    const hostTab = env.addTab("ws-a", { url: "https://host.test/", title: "Host", group: staleGroup });
    const tabContent = env.document.createElement("vbox");
    tabContent.className = "tab-content";
    hostTab.appendChild(tabContent);
    const glanceTab = env.addTab("ws-a", { url: "https://preview.test/", title: "Preview", glance: true });
    tabContent.appendChild(glanceTab);

    // Dissolve leaves the Glance preview untouched and refuses to delete a non-empty group.
    const emptyTab = env.addTab("ws-a", { url: "about:blank", title: "", empty: true, group: staleGroup });
    const closingTab = env.addTab("ws-a", { url: "https://closing.test/", title: "Closing", closing: true, group: staleGroup });
    const dissolved = dissolveStaleGroups("ws-a", [{ name: "Dev", domains: ["github.com"] }]);
    assert.equal(dissolved.ungrouped, 1);
    assert.equal(hostTab.parentNode, env.getWorkspace("ws-a").tabsContainer);
    assert.equal(glanceTab.parentNode, tabContent);
    assert.equal(emptyTab.parentNode, staleGroup.groupContainer);
    assert.equal(closingTab.parentNode, staleGroup.groupContainer);
    assert.equal(staleGroup.isConnected, true);

    // Duplicate group with a nested Glance preview leaves the Glance tab behind.
    const canonical = env.addGroup("ws-a", { label: "Docs" });
    const dup = env.addGroup("ws-a", { label: "Docs" });
    const dupHost = env.addTab("ws-a", { url: "https://docs.test/", title: "Docs", group: dup });
    const dupContent = env.document.createElement("vbox");
    dupContent.className = "tab-content";
    dupHost.appendChild(dupContent);
    const dupGlance = env.addTab("ws-a", { url: "https://glance-doc.test/", title: "Doc Glance", glance: true });
    dupContent.appendChild(dupGlance);
    const standaloneGlance = env.addTab("ws-a", { url: "https://solo-glance.test/", title: "Solo Glance", glance: true, group: dup });

    const cons = consolidateDuplicateGroups("ws-a");
    assert.equal(cons.mergedLabels, 1);
    assert.equal(dupHost.parentNode, canonical.groupContainer);
    assert.equal(dupGlance.parentNode, dupContent);
    assert.equal(standaloneGlance.parentNode, dup.groupContainer);
    assert.equal(dup.isConnected, true);
  });

  it("clears stale aria-hidden on split-view tabs moved out of a collapsed folder group", (t) => {
    const { env } = setupPass2Env(t);

    // Case 1: dissolveStaleGroups moves a nested split view out of a collapsed folder to tabsContainer.
    const staleCollapsed = env.addGroup("ws-a", { label: "OldCollapsed", collapsed: true });
    const staleSplit = env.addSplitView("ws-a", [], { group: staleCollapsed });
    const s1 = env.addTab("ws-a", { url: "https://cs1.test/", title: "CS1", splitView: staleSplit });
    const s2 = env.addTab("ws-a", { url: "https://cs2.test/", title: "CS2", splitView: staleSplit });
    s1.setAttribute(ARIA_HIDDEN_ATTR, "true");
    s2.setAttribute(ARIA_HIDDEN_ATTR, "true");

    const dissolved = dissolveStaleGroups("ws-a", []);
    assert.equal(dissolved.dissolved, 1);
    assert.equal(staleSplit.parentNode, env.getWorkspace("ws-a").tabsContainer);
    assert.equal(s1.getAttribute(ARIA_HIDDEN_ATTR), null);
    assert.equal(s2.getAttribute(ARIA_HIDDEN_ATTR), null);

    // Case 2: consolidateDuplicateGroups moves a nested split view from a collapsed dup into an expanded canonical.
    const canonicalOpen = env.addGroup("ws-a", { label: "Work", collapsed: false });
    const dupCollapsed = env.addGroup("ws-a", { label: "Work", collapsed: true });
    const dupSplit = env.addSplitView("ws-a", [], { group: dupCollapsed });
    const ds1 = env.addTab("ws-a", { url: "https://cd1.test/", title: "CD1", splitView: dupSplit });
    const ds2 = env.addTab("ws-a", { url: "https://cd2.test/", title: "CD2", splitView: dupSplit });
    ds1.setAttribute(ARIA_HIDDEN_ATTR, "true");
    ds2.setAttribute(ARIA_HIDDEN_ATTR, "true");

    consolidateDuplicateGroups("ws-a");
    assert.equal(canonicalOpen.contains(dupSplit), true);
    assert.equal(ds1.getAttribute(ARIA_HIDDEN_ATTR), null);
    assert.equal(ds2.getAttribute(ARIA_HIDDEN_ATTR), null);

    // Case 3: canonical group is collapsed, so merged split-view tabs stay hidden.
    const canonicalClosed = env.addGroup("ws-a", { label: "Muted", collapsed: true });
    const dupClosed = env.addGroup("ws-a", { label: "Muted", collapsed: true });
    const mutedSplit = env.addSplitView("ws-a", [], { group: dupClosed });
    const ms1 = env.addTab("ws-a", { url: "https://cm1.test/", title: "CM1", splitView: mutedSplit });
    ms1.setAttribute(ARIA_HIDDEN_ATTR, "true");

    consolidateDuplicateGroups("ws-a");
    assert.equal(canonicalClosed.contains(mutedSplit), true);
    assert.equal(canonicalClosed.collapsed, true);
    assert.equal(ms1.getAttribute(ARIA_HIDDEN_ATTR), "true");
  });

  it("preserves user-chosen color when auto-adding a rule from a mid-flight merged group", (t) => {
    const { env } = setupPass2Env(t, { newGroupBehavior: AUTO_ADD_MODE });

    const existing = env.addGroup("ws-a", { label: "Reading", color: "purple" });
    const t1 = env.addTab("ws-a", { url: "https://blog.test/post", title: "Post" });

    const res = applyPass2(
      {
        assignedToExisting: [],
        newGroups: [{ name: "Reading", tabs: [makeTabInfo(t1, 0)] }],
        skipped: [],
      },
      "ws-a",
      [],
    );

    assert.equal(res.newGroupsCreated, 0);
    assert.equal(res.movedToExisting, 1);
    assert.equal(res.newRulesCreated, 1);
    assert.equal(existing.contains(t1), true);
    const readingRule = readRulesPref().find((r) => r.name === "Reading");
    assert.equal(readingRule.color, "purple");
    assert.deepEqual(readingRule.domains, ["blog.test"]);
  });

  it("strict-mode ejection skips an unmatched grouped tab that navigated mid-flight", async (t) => {
    const { env } = setupPass2Env(t, {
      extraPrefs: {
        [CONFIG.RULES_PREF]: JSON.stringify([
          { name: "Dev", domains: ["github.com"], titleTerms: [] },
        ]),
        [CONFIG.STRICT_RULES_PREF]: true,
        [CONFIG.AI_ENGINE_PREF]: "off",
      },
    });

    const devSeed = env.addTab("ws-a", { url: "https://github.com/seed", title: "Seed" });
    const devGroup = env.addGroup("ws-a", { label: "Dev", tabs: [devSeed] });
    const toMove = env.addTab("ws-a", { url: "https://github.com/pr", title: "PR" });
    const navUnmatched = env.addTab("ws-a", { url: "https://old.test/1", title: "Old", group: devGroup });
    const stayUnmatched = env.addTab("ws-a", { url: "https://other.test/1", title: "Other", group: devGroup });

    const origMove = env.gBrowser.moveTabToExistingGroup.bind(env.gBrowser);
    env.gBrowser.moveTabToExistingGroup = (tab, group) => {
      origMove(tab, group);
      if (tab === toMove) {
        navUnmatched.navigate("https://bank.example/login");
      }
    };

    await handleOrganizeClick();

    // Unmatched tab that stayed on its domain was ejected; navigated tab was skipped safely.
    assert.equal(stayUnmatched.parentNode, env.getWorkspace("ws-a").tabsContainer);
    assert.equal(navUnmatched.parentNode, devGroup.groupContainer);
  });
});

const ollamaTransientPrefs = (rules) => ({
  [CONFIG.RULES_PREF]: JSON.stringify(rules),
  [CONFIG.AI_ENGINE_PREF]: "ollama",
  [CONFIG.AI_EXISTING_BEHAVIOR_PREF]: "transient",
  [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "transient",
  [CONFIG.AI_OLLAMA_HOST_PREF]: "http://127.0.0.1:11434",
  [CONFIG.AI_OLLAMA_MODEL_PREF]: "test-model",
});

const installOllamaMockFetch = (t, onGenerate) => {
  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = prevFetch;
  });
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/api/tags")) {
      return { ok: true, json: async () => ({ models: [{ name: "test-model" }] }) };
    }
    if (u.includes("/api/generate")) {
      const responseMap = await onGenerate();
      return { ok: true, text: async () => "", json: async () => ({ response: JSON.stringify(responseMap) }) };
    }
    return { ok: false, status: 404, text: async () => "not found", json: async () => ({}) };
  };
};

describe("handleOrganizeClick mid-sort workspace switch", () => {
  it("keeps mutations in Workspace A and clears Workspace A wand thinking class after switching to Workspace B mid-Pass-2", async (t) => {
    const { env } = setupPass2Env(t, {
      workspaces: ["ws-a", "ws-b"],
      extraPrefs: ollamaTransientPrefs([
        { name: "Dev", domains: ["github.com"], titleTerms: [] },
      ]),
    });

    const aDev = env.addTab("ws-a", { url: "https://github.com/a", title: "GH A" });
    const aGroup = env.addGroup("ws-a", { label: "Dev", tabs: [aDev] });
    const aNew1 = env.addTab("ws-a", { url: "https://recipe1.test/", title: "Pasta" });
    const aNew2 = env.addTab("ws-a", { url: "https://recipe2.test/", title: "Bread" });
    const bTab = env.addTab("ws-b", { url: "https://stay.wsb.test/", title: "Stay B" });
    const bSnapshot = env.getWorkspace("ws-b").tabsContainer.children.slice();

    installOllamaMockFetch(t, () => {
      // Confirm wand A is marked thinking while Pass 2 is in flight, then switch to Workspace B.
      assert.equal(env.getWandButton("ws-a").classList.contains("zao-thinking"), true);
      assert.equal(env.getWandButton("ws-b").classList.contains("zao-thinking"), false);
      env.gZenWorkspaces.switchWorkspace("ws-b");
      return { 0: "Cooking", 1: "Cooking" };
    });

    await handleOrganizeClick();

    // Workspace A wand stopped pulsing; Workspace B was never touched.
    assert.equal(env.getWandButton("ws-a").classList.contains("zao-thinking"), false);
    assert.equal(env.getWandButton("ws-b").classList.contains("zao-thinking"), false);

    // New "Cooking" group landed inside Workspace A, not Workspace B.
    const cookingA = findGroupByLabel("Cooking", "ws-a");
    assert.ok(cookingA);
    assert.equal(cookingA.parentNode, env.getWorkspace("ws-a").tabsContainer);
    assert.equal(cookingA.contains(aNew1), true);
    assert.equal(cookingA.contains(aNew2), true);
    assert.equal(aGroup.contains(aDev), true);

    assert.equal(findGroupByLabel("Cooking", "ws-b"), null);
    assert.deepEqual(env.getWorkspace("ws-b").tabsContainer.children, bSnapshot);
    assert.equal(bTab.parentNode, env.getWorkspace("ws-b").tabsContainer);
  });
});

const attachScrollbox = (wsEl, { scrollTop = 0, clientHeight = 600, scrollHeight = 1600 } = {}) => {
  const scrollToCalls = [];
  const scroller = {
    scrollTop,
    clientHeight,
    scrollHeight,
    scrollToCalls,
    scrollTo(opts) {
      scrollToCalls.push(opts);
      this.scrollTop = opts.top;
    },
    getBoundingClientRect: () => ({ top: 0, bottom: clientHeight, height: clientHeight }),
  };
  const listeners = new Map();
  const arrowScrollbox = {
    scrollbox: scroller,
    _ensureElementIsVisibleAnimationFrame: 0,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(evt) {
      for (const fn of [...(listeners.get(evt.type) || [])]) fn(evt);
    },
    listenerCount(type) {
      return (listeners.get(type) || []).length;
    },
  };
  wsEl.scrollbox = arrowScrollbox;
  return { arrowScrollbox, scroller };
};

const wsListenerCount = (el, type) => (el._listeners.get(type) || []).length;

const assertClearedGroupColors = (groupEl) => {
  assert.equal(groupEl.hasAttribute("color"), false);
  for (const prop of NATIVE_TAB_GROUP_COLOR_PROPS) {
    assert.equal(groupEl.style.getPropertyValue(prop), "", `expected ${prop} to be cleared`);
  }
  assert.equal(groupEl.style.getPropertyValue("--tab-group-line-color"), "");
  assert.equal(groupEl.style.getPropertyValue(GROUP_STYLE_PROPS.gradient), "");
  assert.equal(groupEl.classList.contains(GROUP_STYLE_CLASSES.hasGradient), false);
};

const installFakeRaf = (win) => {
  const cancelledIds = [];
  const callbacks = new Map();
  let nextId = 100;
  win.requestAnimationFrame = (cb) => {
    const id = ++nextId;
    callbacks.set(id, cb);
    return id;
  };
  win.cancelAnimationFrame = (id) => {
    cancelledIds.push(id);
    callbacks.delete(id);
  };
  const flush = () => {
    for (const cb of [...callbacks.values()]) cb();
    callbacks.clear();
  };
  return { cancelledIds, callbacks, flush };
};

describe("overflowing sidebar ordering mid-Pass-2 and scrollWorkspaceToTop", () => {
  it("anchors new groups at periphery, moves unsorted tabs above all Pass 1 groups mid-Pass-2, and holds scrollTop at 0", async (t) => {
    const { env } = setupPass2Env(t, {
      workspaces: ["ws-a"],
      extraPrefs: ollamaTransientPrefs([
        { name: "Dev", domains: ["github.com"], titleTerms: [] },
        { name: "Docs", domains: ["developer.mozilla.org"], titleTerms: [] },
        { name: "Media", domains: ["youtube.com"], titleTerms: [] },
      ]),
    });

    const wsEl = env.getWorkspace("ws-a");
    const { arrowScrollbox, scroller } = attachScrollbox(wsEl);

    // Seed a realistic 24-tab overflowing workspace:
    // leading zen-empty-tab, existing groups, rule-matched tabs, and unsorted tabs at the bottom.
    const emptyTab = env.addTab("ws-a", { url: "about:blank", title: "", empty: true });
    const existingMediaTabs = Array.from({ length: 4 }, (_, i) =>
      env.addTab("ws-a", { url: `https://youtube.com/watch?v=${i}`, title: `Video ${i}` }),
    );
    env.addGroup("ws-a", { label: "Media", tabs: existingMediaTabs });

    const existingDocsTabs = Array.from({ length: 4 }, (_, i) =>
      env.addTab("ws-a", { url: `https://developer.mozilla.org/doc/${i}`, title: `Doc ${i}` }),
    );
    env.addGroup("ws-a", { label: "Docs", tabs: existingDocsTabs });

    for (let i = 0; i < 6; i++) {
      env.addTab("ws-a", { url: `https://github.com/org/repo-${i}`, title: `Repo ${i}` });
    }
    for (let i = 0; i < 4; i++) {
      env.addTab("ws-a", { url: `https://developer.mozilla.org/new/${i}`, title: `New Doc ${i}` });
    }

    const unsortedTabs = Array.from({ length: 5 }, (_, i) =>
      env.addTab("ws-a", { url: `https://unsorted-${i}.test/page`, title: `Unsorted ${i}` }),
    );
    // Mark an unsorted tab as selected to mimic active tab relocation during organize.
    unsortedTabs[2].setAttribute("selected", "true");

    // Verify findSafeInsertAnchor always picks periphery (never emptyTab or an ungrouped tab).
    assert.equal(findSafeInsertAnchor("ws-a").id, "tabbrowser-arrowscrollbox-periphery");

    // Simulate Zen jumping scrollTop to the bottom whenever tabs move into groups.
    const origAddGroup = env.gBrowser.addTabGroup.bind(env.gBrowser);
    env.gBrowser.addTabGroup = (...args) => {
      const g = origAddGroup(...args);
      scroller.scrollTop = 640;
      arrowScrollbox._ensureElementIsVisibleAnimationFrame = 17;
      return g;
    };
    const origMoveToGroup = env.gBrowser.moveTabToExistingGroup.bind(env.gBrowser);
    env.gBrowser.moveTabToExistingGroup = (...args) => {
      origMoveToGroup(...args);
      scroller.scrollTop = 680;
    };

    const cancelledFrames = [];
    env.window.cancelAnimationFrame = (id) => cancelledFrames.push(id);

    let sawMidPass2Order = false;
    installOllamaMockFetch(t, () => {
      // MID-RUN assertion while Pass 2 is in flight:
      // emptyTab -> all 5 unsorted tabs at top -> rule groups in rule order (Dev, Docs, Media) -> periphery.
      const children = wsEl.tabsContainer.children;
      assert.equal(children[0], emptyTab);
      assert.deepEqual(children.slice(1, 6), unsortedTabs);
      const groupLabels = children
        .filter((el) => el.tagName === TAB_GROUP_TAG)
        .map((el) => el.getAttribute("label"));
      assert.deepEqual(groupLabels, ["Dev", "Docs", "Media"]);
      assert.equal(children[children.length - 1].id, "tabbrowser-arrowscrollbox-periphery");
      assert.equal(scroller.scrollTop, 0);
      assert.equal(arrowScrollbox._ensureElementIsVisibleAnimationFrame, 0);
      assert.ok(cancelledFrames.includes(17));
      sawMidPass2Order = true;

      return { 0: "Reading", 1: "Reading", 2: "Reading" };
    });

    await handleOrganizeClick({ now: () => 5000 });

    assert.equal(sawMidPass2Order, true);
    assert.equal(scroller.scrollTop, 0);

    // Remaining 2 skipped unsorted tabs stay at top above all groups including new "Reading".
    const finalChildren = wsEl.tabsContainer.children;
    assert.equal(finalChildren[0], emptyTab);
    assert.deepEqual(finalChildren.slice(1, 3), unsortedTabs.slice(3, 5));
    const finalGroupLabels = finalChildren
      .filter((el) => el.tagName === TAB_GROUP_TAG)
      .map((el) => el.getAttribute("label"));
    assert.deepEqual(finalGroupLabels, ["Dev", "Docs", "Media", "Reading"]);
  });

  it("findSafeInsertAnchor falls back to first folder group and last child when periphery is absent", (t) => {
    const env = createFakeZenEnv({
      workspaces: ["ws-noperiph"],
      activeWorkspace: "ws-noperiph",
      includePeriphery: false,
    });
    t.after(env.install());

    const emptyTab = env.addTab("ws-noperiph", { url: "about:blank", title: "", empty: true });
    const t1 = env.addTab("ws-noperiph", { url: "https://one.test/", title: "One" });
    const t2 = env.addTab("ws-noperiph", { url: "https://two.test/", title: "Two" });
    // Without periphery or groups, falls back to last child (below leading ungrouped tabs).
    assert.equal(findSafeInsertAnchor("ws-noperiph"), t2);
    assert.notEqual(findSafeInsertAnchor("ws-noperiph"), emptyTab);

    // With a folder group present and no periphery, falls back to the first folder group.
    const groupedTab = env.addTab("ws-noperiph", { url: "https://three.test/", title: "Three" });
    const folder = env.addGroup("ws-noperiph", { label: "Existing", tabs: [groupedTab] });
    assert.equal(findSafeInsertAnchor("ws-noperiph"), folder);
    assert.equal(findSafeInsertAnchor("ws-noperiph", t1), t1);
  });

  const setupScrollGuardEnv = (t, scrollOpts) => {
    const env = createFakeZenEnv({ workspaces: ["ws-a"], activeWorkspace: "ws-a" });
    t.after(env.install());
    const wsEl = env.getWorkspace("ws-a");
    const { arrowScrollbox, scroller } = attachScrollbox(wsEl, scrollOpts);
    const bgDeferred = createDeferred();
    const flushDeferred = createDeferred();
    const raf = installFakeRaf(env.window);
    return { env, wsEl, arrowScrollbox, scroller, bgDeferred, flushDeferred, raf };
  };

  it("scrollWorkspaceToTop neutralizes pending rAF, _backgroundTabScrollPromise, promiseDocumentFlushed, and rAF jumps", async (t) => {
    const { env, wsEl, arrowScrollbox, scroller, bgDeferred, flushDeferred, raf } =
      setupScrollGuardEnv(t, { scrollTop: 600 });
    arrowScrollbox._ensureElementIsVisibleAnimationFrame = 42;

    env.gBrowser.tabContainer._backgroundTabScrollPromise = bgDeferred.promise.then(() => {
      // Simulate Zen's _notifyBackgroundTab calling ensureElementIsVisible on resolve.
      scroller.scrollTop = 600;
      arrowScrollbox._ensureElementIsVisibleAnimationFrame = 77;
    });
    env.window.promiseDocumentFlushed = () =>
      flushDeferred.promise.then(() => {
        scroller.scrollTop = 600;
      });

    scrollWorkspaceToTop("ws-a");

    // Synchronous snap clears initial pending rAF and resets scrollTop to 0 instantly.
    assert.equal(scroller.scrollTop, 0);
    assert.deepEqual(scroller.scrollToCalls[0], { top: 0, behavior: "instant" });
    assert.equal(arrowScrollbox._ensureElementIsVisibleAnimationFrame, 0);
    assert.deepEqual(raf.cancelledIds, [42]);
    // Capture-phase listener attaches on ancestor workspaceEl to outrun Zen's arrowScrollbox wheel handler.
    assert.equal(wsListenerCount(wsEl, "wheel"), 1);
    assert.equal(wsEl._listeners.get("wheel")[0].capture, true);
    assert.equal(wsEl._listeners.get("wheel")[0].opts?.passive, true);

    // Resolve _backgroundTabScrollPromise -> cancels its newly queued rAF 77 and snaps back to 0.
    bgDeferred.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(scroller.scrollTop, 0);
    assert.equal(arrowScrollbox._ensureElementIsVisibleAnimationFrame, 0);
    assert.ok(raf.cancelledIds.includes(77));

    // Resolve promiseDocumentFlushed -> snaps back to 0 and queues one final rAF.
    flushDeferred.resolve();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(scroller.scrollTop, 0);
    assert.equal(raf.callbacks.size, 1);

    // Even if scrollTop jumped again before the frame, final rAF resets to 0 and cleans up listeners.
    scroller.scrollTop = 600;
    raf.flush();
    assert.equal(scroller.scrollTop, 0);
    assert.equal(wsListenerCount(wsEl, "wheel"), 0);
    assert.equal(wsListenerCount(wsEl, "pointerdown"), 0);
    assert.equal(wsListenerCount(wsEl, "touchstart"), 0);
  });

  it("scrollWorkspaceToTop stops on user wheel, supersedes overlapping calls, and handles tall pinned sections", async (t) => {
    const { env, wsEl, arrowScrollbox, scroller, bgDeferred, flushDeferred, raf } =
      setupScrollGuardEnv(t, { scrollTop: 500, clientHeight: 600, scrollHeight: 1800 });

    env.gBrowser.tabContainer._backgroundTabScrollPromise = bgDeferred.promise;
    env.window.promiseDocumentFlushed = () => flushDeferred.promise;

    // Overlapping calls must tear down prior listeners rather than stacking them.
    scrollWorkspaceToTop("ws-a");
    scrollWorkspaceToTop("ws-a");
    assert.equal(scroller.scrollTop, 0);
    assert.equal(wsListenerCount(wsEl, "wheel"), 1);

    // User manually scrolls down with wheel -> must immediately abort guard and never fight user.
    scroller.scrollTop = 340;
    wsEl.dispatchEvent({ type: "wheel" });
    assert.equal(wsListenerCount(wsEl, "wheel"), 0);
    assert.equal(wsListenerCount(wsEl, "pointerdown"), 0);
    assert.equal(wsListenerCount(wsEl, "touchstart"), 0);

    bgDeferred.resolve();
    flushDeferred.resolve();
    await new Promise((r) => setTimeout(r, 0));
    raf.flush();
    assert.equal(scroller.scrollTop, 340);

    // Tall pinned-tabs section pushing separator below clientHeight keeps separator visible near top.
    const sep = wsEl.querySelector(".pinned-tabs-container-separator");
    scroller.scrollTop = 0;
    sep.getBoundingClientRect = () => ({ top: 720, bottom: 752, height: 32 });
    env.gBrowser.tabContainer._backgroundTabScrollPromise = null;
    env.window.promiseDocumentFlushed = undefined;
    env.window.requestAnimationFrame = undefined;

    scrollWorkspaceToTop("ws-a");
    assert.equal(scroller.scrollTop, 720);
    assert.equal(wsListenerCount(wsEl, "wheel"), 0);

    // Non-overflowing sidebar with subpixel sep bottom clamps cleanly to 0 (scrollHeight > 0).
    scroller.clientHeight = 600;
    scroller.scrollHeight = 600;
    scroller.scrollTop = 0;
    sep.getBoundingClientRect = () => ({ top: 580, bottom: 600.4, height: 20.4 });
    scrollWorkspaceToTop("ws-a");
    assert.equal(scroller.scrollTop, 0);

    // Falls back to arrowScrollbox when workspaceEl lacks addEventListener.
    wsEl.addEventListener = undefined;
    env.window.requestAnimationFrame = (cb) => {
      raf.callbacks.set(999, cb);
      return 999;
    };
    scrollWorkspaceToTop("ws-a");
    assert.equal(arrowScrollbox.listenerCount("wheel"), 1);
    arrowScrollbox.dispatchEvent({ type: "wheel" });
    assert.equal(arrowScrollbox.listenerCount("wheel"), 0);
  });

  it("scrollWorkspaceToTop cleans up on rejected promises, zero-return rAF, and never-resolving deferreds", async (t) => {
    const { env, wsEl, scroller, bgDeferred, flushDeferred, raf } =
      setupScrollGuardEnv(t, { scrollTop: 400 });

    // 1. Rejected flush promise still completes cleanup and snaps via rAF.
    env.window.promiseDocumentFlushed = () => Promise.reject(new Error("flush aborted"));
    scrollWorkspaceToTop("ws-a");
    await new Promise((r) => setTimeout(r, 0));
    raf.flush();
    assert.equal(scroller.scrollTop, 0);
    assert.equal(wsListenerCount(wsEl, "wheel"), 0);

    // 2. Zero-return requestAnimationFrame cleans up immediately instead of leaking listeners.
    env.window.promiseDocumentFlushed = undefined;
    env.window.requestAnimationFrame = () => 0;
    scrollWorkspaceToTop("ws-a");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(wsListenerCount(wsEl, "wheel"), 0);

    // 3. Never-resolving deferreds clean up after the bounded timeout and late resolution does not snap.
    env.window.requestAnimationFrame = (cb) => {
      raf.callbacks.set(500, cb);
      return 500;
    };
    env.gBrowser.tabContainer._backgroundTabScrollPromise = bgDeferred.promise;
    env.window.promiseDocumentFlushed = () => flushDeferred.promise;

    scrollWorkspaceToTop("ws-a", { guardTimeoutMs: 25 });
    assert.equal(wsListenerCount(wsEl, "wheel"), 1);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(wsListenerCount(wsEl, "wheel"), 0);
    assert.equal(wsListenerCount(wsEl, "pointerdown"), 0);
    assert.equal(wsListenerCount(wsEl, "touchstart"), 0);

    scroller.scrollTop = 275;
    bgDeferred.resolve();
    flushDeferred.resolve();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(scroller.scrollTop, 275);
  });
});

describe("Fresh Rebuild and transient AI Look & Feel styling", () => {
  const seedFreshRebuildRun = (t, { env, tabSpecs, responseMap }) => {
    for (const spec of tabSpecs) {
      env.addTab("ws-a", spec);
    }
    installOllamaMockFetch(t, () => responseMap);
  };

  it("applies minimal style and clears native rainbow colors for Fresh Rebuild even with TabGroupCreate active", async (t) => {
    const savedRules = [
      { name: "Dev", domains: ["github.com"], color: "blue", icon: "💻" },
      { name: "Docs", domains: ["developer.mozilla.org"], color: "purple" },
    ];
    const { env } = setupPass2Env(t, {
      workspaces: ["ws-a"],
      extraPrefs: {
        ...ollamaTransientPrefs(savedRules),
        [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "fresh-categories",
        [CONFIG.MINIMAL_STYLE_PREF]: true,
      },
    });

    // Wire TabGroupCreate on addTabGroup just like live Zen 1.27b.
    const tabContainerListeners = new Map();
    env.gBrowser.tabContainer.addEventListener = (type, fn) => {
      if (!tabContainerListeners.has(type)) tabContainerListeners.set(type, []);
      tabContainerListeners.get(type).push(fn);
    };
    const origAddTabGroup = env.gBrowser.addTabGroup.bind(env.gBrowser);
    env.gBrowser.addTabGroup = (...args) => {
      const group = origAddTabGroup(...args);
      if (group) {
        for (const fn of tabContainerListeners.get("TabGroupCreate") || []) {
          fn({ type: "TabGroupCreate", target: group });
        }
      }
      return group;
    };
    setupTabGroupCreateHook();

    seedFreshRebuildRun(t, {
      env,
      tabSpecs: [
        { url: "https://recipe1.test/pasta", title: "Pasta" },
        { url: "https://recipe2.test/soup", title: "Soup" },
        { url: "https://github.com/a", title: "Repo A" },
        { url: "https://github.com/b", title: "Repo B" },
      ],
      responseMap: { 0: "Cooking", 1: "Cooking", 2: "Dev", 3: "Dev" },
    });

    await handleOrganizeClick({ now: () => 8000 });
    // Flush deferred TabGroupCreate setTimeout(..., 0) hooks to ensure they do not re-paint colors.
    await new Promise((r) => setTimeout(r, 10));

    const cooking = findGroupByLabel("Cooking", "ws-a");
    const dev = findGroupByLabel("Dev", "ws-a");
    assert.ok(cooking, "expected Cooking Fresh Rebuild group");
    assert.ok(dev, "expected Dev Fresh Rebuild group");

    assert.equal(cooking.classList.contains(GROUP_STYLE_CLASSES.minimal), true);
    assertClearedGroupColors(cooking);
    assert.equal(cooking.classList.contains(GROUP_STYLE_CLASSES.hasIcon), false);

    assert.equal(dev.classList.contains(GROUP_STYLE_CLASSES.minimal), true);
    assertClearedGroupColors(dev);
    assert.equal(dev.classList.contains(GROUP_STYLE_CLASSES.hasIcon), true);
    assert.equal(dev.style.getPropertyValue(GROUP_STYLE_PROPS.icon), JSON.stringify("💻"));
  });

  it("keeps a collapsed duplicate protected from break-up after consolidation", async (t) => {
    const { env } = setupPass2Env(t, {
      extraPrefs: {
        [CONFIG.AI_ENGINE_PREF]: "off",
        [CONFIG.BREAK_UP_AI_OFF_PREF]: true,
        [CONFIG.KEEP_COLLAPSED_PREF]: true,
      },
    });
    for (const [host, collapsed] of [["a.test", false], ["b.test", true]]) {
      const group = env.addGroup("ws-a", { label: "Work", collapsed });
      env.addTab("ws-a", { url: `https://${host}/`, title: host, group });
    }

    await handleOrganizeClick({ now: () => 9500 });

    const work = findGroupByLabel("Work", "ws-a");
    assert.ok(work);
    assert.equal(work.collapsed, true);
    assert.equal(work.querySelectorAll("tab").length, 2);
  });

  it("applies minimal style to Group Once (transient) and Preview Only (identify-only) groups", async (t) => {
    const { prefs, env } = setupPass2Env(t, {
      workspaces: ["ws-a"],
      extraPrefs: {
        ...ollamaTransientPrefs([{ name: "Dev", domains: ["github.com"], color: "blue" }]),
        [CONFIG.MINIMAL_STYLE_PREF]: true,
      },
    });

    seedFreshRebuildRun(t, {
      env,
      tabSpecs: [
        { url: "https://news1.test/", title: "News 1" },
        { url: "https://news2.test/", title: "News 2" },
      ],
      responseMap: { 0: "News", 1: "News" },
    });

    await handleOrganizeClick({ now: () => 9000 });
    const news = findGroupByLabel("News", "ws-a");
    assert.ok(news);
    assert.equal(news.classList.contains(GROUP_STYLE_CLASSES.minimal), true);
    assertClearedGroupColors(news);

    // Direct applyPass2 for identify-only mode also strips Zen default native colors under minimal style.
    prefs.setStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, "identify-only");
    const t1 = env.addTab("ws-a", { url: "https://travel1.test/", title: "Flights" });
    const t2 = env.addTab("ws-a", { url: "https://travel2.test/", title: "Hotels" });
    applyPass2(
      {
        assignedToExisting: [],
        newGroups: [{ name: "Travel", tabs: [makeTabInfo(t1, 0), makeTabInfo(t2, 1)] }],
        skipped: [],
      },
      "ws-a",
      [],
    );
    const travel = findGroupByLabel("Travel", "ws-a");
    assert.ok(travel);
    assert.equal(travel.classList.contains(GROUP_STYLE_CLASSES.minimal), true);
    assertClearedGroupColors(travel);
  });

  it("preserves Fresh Rebuild colors when minimal style is off and toggles cleanly with rule-colored groups", async (t) => {
    const customDataUrl = "data:image/png;base64,iVBORw0KGgo=";
    const savedRules = [
      { name: "Dev", domains: ["github.com"], color: "blue", color2: "purple", icon: "custom:star" },
      { name: "Docs", domains: ["developer.mozilla.org"], color: "#2288cc" },
    ];
    const { prefs, env } = setupPass2Env(t, {
      workspaces: ["ws-a"],
      extraPrefs: {
        ...ollamaTransientPrefs(savedRules),
        [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "fresh-categories",
        [CONFIG.MINIMAL_STYLE_PREF]: false,
        [CONFIG.GRADIENT_STYLE_PREF]: "left-right",
        [CONFIG.CUSTOM_ICONS_PREF]: JSON.stringify([
          { id: "custom:star", name: "Star", dataUrl: customDataUrl },
        ]),
      },
    });

    seedFreshRebuildRun(t, {
      env,
      tabSpecs: [
        { url: "https://recipe1.test/pasta", title: "Pasta" },
        { url: "https://recipe2.test/soup", title: "Soup" },
        { url: "https://github.com/a", title: "Repo A" },
        { url: "https://developer.mozilla.org/a", title: "MDN" },
      ],
      responseMap: { 0: "Cooking", 1: "Cooking", 2: "Dev", 3: "Docs" },
    });

    await handleOrganizeClick({ now: () => 10000 });

    const cooking = findGroupByLabel("Cooking", "ws-a");
    const dev = findGroupByLabel("Dev", "ws-a");
    const docs = findGroupByLabel("Docs", "ws-a");
    assert.ok(cooking && dev && docs);

    // Non-minimal Fresh Rebuild keeps assigned color on new non-rule group and preserves rule styling.
    assert.equal(cooking.classList.contains(GROUP_STYLE_CLASSES.minimal), false);
    assert.ok(cooking.style.getPropertyValue(GROUP_STYLE_PROPS.color).startsWith("var(--tab-group-"));
    assert.equal(dev.color, "blue");
    assert.equal(dev.classList.contains(GROUP_STYLE_CLASSES.hasGradient), true);
    assert.equal(dev.classList.contains(GROUP_STYLE_CLASSES.hasCustomIcon), true);
    assert.equal(docs.style.getPropertyValue(GROUP_STYLE_PROPS.color), "#2288cc");

    // Toggling minimal ON strips colors on ALL groups (rule + Fresh Rebuild) while keeping custom icons.
    prefs.setBoolPref(CONFIG.MINIMAL_STYLE_PREF, true);
    syncAllGroupColors("ws-a", savedRules);
    for (const g of [cooking, dev, docs]) {
      assert.equal(g.classList.contains(GROUP_STYLE_CLASSES.minimal), true);
      assertClearedGroupColors(g);
    }
    assert.equal(dev.classList.contains(GROUP_STYLE_CLASSES.hasCustomIcon), true);

    // Toggling minimal OFF removes .zao-minimal and restores both rule styling and Fresh Rebuild color.
    prefs.setBoolPref(CONFIG.MINIMAL_STYLE_PREF, false);
    syncAllGroupColors("ws-a", savedRules);
    assert.equal(cooking.classList.contains(GROUP_STYLE_CLASSES.minimal), false);
    assert.equal(
      cooking.style.getPropertyValue(GROUP_STYLE_PROPS.color),
      `var(--tab-group-${cooking.color})`,
    );
    assert.equal(dev.classList.contains(GROUP_STYLE_CLASSES.minimal), false);
    assert.equal(dev.color, "blue");
    assert.equal(dev.classList.contains(GROUP_STYLE_CLASSES.hasGradient), true);
    assert.equal(dev.classList.contains(GROUP_STYLE_CLASSES.hasCustomIcon), true);
    assert.equal(docs.classList.contains(GROUP_STYLE_CLASSES.minimal), false);
    assert.equal(docs.style.getPropertyValue(GROUP_STYLE_PROPS.color), "#2288cc");
  });
});

describe("applyPass2 with the Brainstorm review policy", () => {
  const rules = [{ name: "Dev", domains: ["github.com"] }];
  const snapshot = JSON.stringify(rules);

  // Dev is an open rule group; "Reading" is proposed as a new group.
  const run = (t, { canSave = () => true, rulesSnapshot = snapshot, approve = true, devOpen = true } = {}) => {
    const { prefs, env } = setupPass2Env(t, {
      newGroupBehavior: AUTO_ADD_MODE,
      extraPrefs: { [CONFIG.RULES_PREF]: snapshot },
    });
    if (devOpen) {
      env.addGroup("ws-a", { label: "Dev", tabs: [env.addTab("ws-a", { url: "https://github.com/a" })] });
    }
    const info = (url, opts) => makeTabInfo(env.addTab("ws-a", { url, ...opts }));
    const linear = [info("https://linear.app/1"), info("https://linear.app/2")];
    const unapproved = info("https://unapproved.test/1");
    const reading = [info("https://lwn.net/1"), info("https://lwn.net/2"), info("https://other.test/1")];
    const local = info("moz-extension://local.host/page.html");
    const pinned = info("https://pinned.test/1", { pinned: true });
    const navigated = info("https://moved.test/1");
    navigated._tab.linkedBrowser.currentURI.spec = "https://elsewhere.test/";

    const pass2Result = {
      assignedToExisting: [...linear, unapproved].map((tabInfo) => ({ tabInfo, groupName: "Dev" })),
      newGroups: [{ name: "Reading", tabs: [...reading, local, pinned, navigated] }],
      // Title proposals are never written under review.
      rulePatches: [{ groupName: "Dev", titleTerms: [{ term: "kernel" }] }],
    };
    if (approve) {
      pass2Result.ruleApprovals = {
        rulesSnapshot,
        existingDomains: new Map([["Dev", new Set(["linear.app"])]]),
        newRules: new Map([["Reading", new Set(["lwn.net", "local.host", "pinned.test", "moved.test"])]]),
      };
    }
    const result = applyPass2(pass2Result, "ws-a", rules, {
      policy: BRAINSTORM_REVIEW_POLICY,
      canSaveApprovedRules: canSave,
    });
    return { result, saved: prefs.getStringPref(CONFIG.RULES_PREF) };
  };

  for (const devOpen of [true, false]) {
    it(`saves only approved web hosts, once each (Dev group ${devOpen ? "open" : "missing"})`, (t) => {
      const { result, saved } = run(t, { devOpen });
      const [dev, reading, ...rest] = JSON.parse(saved);
      assert.equal(rest.length, 0);
      assert.deepEqual(dev.domains, ["github.com", "linear.app"]);
      assert.equal(dev.titleTerms?.length ?? 0, 0);
      assert.equal(reading.name, "Reading");
      assert.deepEqual(reading.domains, ["lwn.net"]);
      assert.deepEqual(
        [result.rulesGrown, result.titleTermsGrown, result.newRulesCreated, result.newGroupsCreated],
        [1, 0, 1, 1],
      );
    });
  }

  for (const [name, options] of [
    ["there are no approvals", { approve: false }],
    ["canSaveApprovedRules returns false", { canSave: () => false }],
    ["the rules snapshot no longer matches", { rulesSnapshot: "[]" }],
  ]) {
    it(`moves tabs but writes no rules when ${name}`, (t) => {
      const { result, saved } = run(t, options);
      assert.equal(saved, snapshot);
      assert.equal(result.rulesGrown + result.titleTermsGrown + result.newRulesCreated, 0);
      assert.equal(result.movedToExisting, 3);
      assert.equal(result.newGroupsCreated, 1);
    });
  }
});

describe("Auto-Tidy and Preview Only leave the workspace alone until they apply", () => {
  // Two "Work" groups (the skip-domain tab sits in the first) and a loose tab below them.
  const seed = (t, behavior) => {
    const { env } = setupPass2Env(t, {
      extraPrefs: {
        ...ollamaTransientPrefs([]),
        [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: behavior,
        [CONFIG.SKIP_DOMAINS_PREF]: JSON.stringify(["skip.test"]),
      },
    });
    const tab = (host, group) => env.addTab("ws-a", { url: `https://${host}/`, title: host, group });
    const first = env.addGroup("ws-a", { label: "Work" });
    const tabs = { kept: tab("a.test", first), parked: tab("skip.test", first) };
    const second = env.addGroup("ws-a", { label: "Work" });
    Object.assign(tabs, { placed: tab("b.test", second), placed2: tab("c.test", second), loose: tab("d.test") });
    const layout = () => env.getWorkspace("ws-a").tabsContainer.children.map((el) => [
      el.getAttribute("label"),
      el.getAttribute("style"),
      el.className,
      el.querySelectorAll("tab").map((child) => child.getAttribute("label")),
    ]);
    return { env, tabs, layout };
  };

  it("changes nothing when an Auto-Tidy request fails", async (t) => {
    const { layout } = seed(t, "fresh-categories");
    installOllamaMockFetch(t, () => { throw new Error("boom"); });
    const before = layout();
    await handleOrganizeClick({ now: () => 9100 });
    assert.deepEqual(layout(), before);
  });

  it("changes nothing when a Preview Only plan is cancelled", async (t) => {
    const { env, layout } = seed(t, "identify-only");
    let shown;
    const opened = new Promise((resolve) => { shown = resolve; });
    stubModalDialogs(env, shown);
    // Prompt order is by hostname: a, b, c, d.
    installOllamaMockFetch(t, () => ({ 0: "News", 1: "News", 2: "News", 3: "News" }));
    const before = layout();
    const run = handleOrganizeClick({ now: () => 9200 });
    await opened;
    assert.deepEqual(layout(), before);
    const cancel = env.document.querySelector(".zao-preview-btn-cancel");
    cancel.dispatchEvent({ type: "click", target: cancel, preventDefault() {}, stopPropagation() {} });
    await run;
    assert.deepEqual(layout(), before);
  });

  it("applies Auto-Tidy but leaves tabs the model omitted where they are", async (t) => {
    const { env, tabs } = seed(t, "fresh-categories");
    // a is omitted, b and c are placed, d is explicitly skipped.
    installOllamaMockFetch(t, () => ({ 1: "News", 2: "News", 3: "skipped" }));
    await handleOrganizeClick({ now: () => 9300 });
    const work = findGroupByLabel("Work", "ws-a");
    assert.equal(work.querySelectorAll("tab").length, 1);
    assert.equal(work.contains(tabs.kept), true);
    assert.equal(findGroupByLabel("News", "ws-a").contains(tabs.placed), true);
    assert.equal(tabs.parked.parentNode, env.getWorkspace("ws-a").tabsContainer);
  });
});

describe("rules only ever save web hosts", () => {
  it("skips non-http hosts when auto-adding domains and new rules", (t) => {
    const { prefs, env } = setupPass2Env(t, {
      newGroupBehavior: AUTO_ADD_MODE,
      extraPrefs: {
        [CONFIG.RULES_PREF]: JSON.stringify([{ name: "Dev", domains: ["github.com"] }]),
        [CONFIG.AI_ENGINE_PREF]: "ollama",
        [CONFIG.AI_EXISTING_BEHAVIOR_PREF]: "always-add",
      },
    });
    env.addGroup("ws-a", { label: "Dev", tabs: [env.addTab("ws-a", { url: "https://github.com/a" })] });
    const info = (url) => makeTabInfo(env.addTab("ws-a", { url }));
    const extension = "moz-extension://abc.local/page.html";
    applyPass2({
      assignedToExisting: [{ tabInfo: info(extension), groupName: "Dev" }],
      newGroups: [{ name: "Tools", tabs: [info(extension)] }],
      skipped: [],
    }, "ws-a", [{ name: "Dev", domains: ["github.com"] }]);
    assert.deepEqual(JSON.parse(prefs.getStringPref(CONFIG.RULES_PREF)), [{ name: "Dev", domains: ["github.com"] }]);
  });
});
