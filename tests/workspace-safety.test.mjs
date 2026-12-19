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
  consolidateDuplicateGroups,
  dissolveEmptyGroups,
  dissolveStaleGroups,
  findGroupByLabel,
  findSafeInsertAnchor,
  getWorkspaceElement,
  getWorkspaceTabsContainer,
  moveTabsToTop,
} from "../modules/groups.mjs";
import { applyPass1, runPass1 } from "../modules/pass1.mjs";
import { applyPass2 } from "../modules/ai.mjs";
import { handleOrganizeClick } from "../modules/click-handler.mjs";
import { setupTabGroupContextMenu, teardownTabGroupContextMenu } from "../modules/browser-hooks.mjs";
import { installMockServices } from "./helpers/mock-prefs.mjs";
import {
  ARIA_HIDDEN_ATTR,
  COLLAPSED_ATTR,
  createFakeZenEnv,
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
    assert.equal(dissolveItem.getAttribute("label"), 'Dissolve group "Work"');

    dissolveItem.dispatchEvent({ type: "command", target: dissolveItem });
    assert.equal(plain.parentNode, env.getWorkspace("ws-a").tabsContainer);
    assert.equal(split.parentNode, env.getWorkspace("ws-a").tabsContainer);
    assert.equal(st1.parentNode, split.groupContainer);
    assert.equal(st2.parentNode, split.groupContainer);

    // Right-clicking a standalone split view must not offer "Dissolve group".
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

describe("handleOrganizeClick mid-sort workspace switch", () => {
  it("keeps mutations in Workspace A and clears Workspace A wand thinking class after switching to Workspace B mid-Pass-2", async (t) => {
    const { env } = setupPass2Env(t, {
      workspaces: ["ws-a", "ws-b"],
      extraPrefs: {
        [CONFIG.RULES_PREF]: JSON.stringify([
          { name: "Dev", domains: ["github.com"], titleTerms: [] },
        ]),
        [CONFIG.AI_ENGINE_PREF]: "ollama",
        [CONFIG.AI_EXISTING_BEHAVIOR_PREF]: "transient",
        [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "transient",
        [CONFIG.AI_OLLAMA_HOST_PREF]: "http://127.0.0.1:11434",
        [CONFIG.AI_OLLAMA_MODEL_PREF]: "test-model",
      },
    });

    const aDev = env.addTab("ws-a", { url: "https://github.com/a", title: "GH A" });
    const aGroup = env.addGroup("ws-a", { label: "Dev", tabs: [aDev] });
    const aNew1 = env.addTab("ws-a", { url: "https://recipe1.test/", title: "Pasta" });
    const aNew2 = env.addTab("ws-a", { url: "https://recipe2.test/", title: "Bread" });
    const bTab = env.addTab("ws-b", { url: "https://stay.wsb.test/", title: "Stay B" });
    const bSnapshot = env.getWorkspace("ws-b").tabsContainer.children.slice();

    const prevFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = prevFetch;
    });

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/api/tags")) {
        return {
          ok: true,
          json: async () => ({ models: [{ name: "test-model" }] }),
        };
      }
      if (u.includes("/api/generate")) {
        // Confirm wand A is marked thinking while Pass 2 is in flight, then switch to Workspace B.
        assert.equal(env.getWandButton("ws-a").classList.contains("zao-thinking"), true);
        assert.equal(env.getWandButton("ws-b").classList.contains("zao-thinking"), false);
        env.gZenWorkspaces.switchWorkspace("ws-b");

        return {
          ok: true,
          text: async () => "",
          json: async () => ({
            response: JSON.stringify({ 0: "Cooking", 1: "Cooking" }),
          }),
        };
      }
      return { ok: false, status: 404, text: async () => "not found", json: async () => ({}) };
    };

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
