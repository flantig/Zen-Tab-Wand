import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  LOCAL_PAGE_LABEL,
  shortenHost,
  groupTabsByDomain,
  createPlanState,
  toggleGroupRow,
  toggleDomainInGroup,
  toggleTabInGroup,
  getKeptBuckets,
  getExcludedTabs,
  getPendingTabs,
  computePlanStats,
  buildFilteredPlan,
  applyReassignResult,
} from "../modules/preview-plan.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const makeTab = (id, hostname, title = `Tab ${id}`) => ({
  id,
  hostname,
  title,
  url: hostname ? `https://${hostname}/p/${id}` : `about:blank#${id}`,
});

const makeSingleGroupState = (name, hosts) => {
  const state = createPlanState({
    newGroups: [{ name, tabs: hosts.map((host, idx) => makeTab(idx + 1, host)) }],
  });
  return { state, group: state.newGroups[0] };
};

const assertGroupState = (group, kept, prevKeptTabs, keptFlags) => {
  assert.equal(group.kept, kept);
  assert.deepEqual(group.prevKeptTabs, prevKeptTabs);
  assert.deepEqual(group.tabs.map((t) => t.kept), keptFlags);
};

describe("preview-plan module contract", () => {
  it("has zero import statements", () => {
    const src = fs.readFileSync(path.join(__dirname, "../modules/preview-plan.mjs"), "utf8");
    assert.equal(/^\s*import\b/m.test(src), false);
  });
});

describe("shortenHost", () => {
  it("preserves news.ycombinator.com and app subdomains", () => {
    assert.equal(shortenHost("news.ycombinator.com"), "news.ycombinator.com");
    assert.equal(shortenHost("flights.google.com"), "flights.google.com");
    assert.equal(shortenHost("doc.rust-lang.org"), "doc.rust-lang.org");
  });

  it("strips only www., m., mobile., and en. when 3+ labels exist", () => {
    assert.equal(shortenHost("www.github.com"), "github.com");
    assert.equal(shortenHost("m.youtube.com"), "youtube.com");
    assert.equal(shortenHost("mobile.twitter.com"), "twitter.com");
    assert.equal(shortenHost("en.wikipedia.org"), "wikipedia.org");
    assert.equal(shortenHost("en.m.wikipedia.org"), "wikipedia.org");
    assert.equal(shortenHost("www.news.ycombinator.com"), "news.ycombinator.com");
    assert.equal(shortenHost("WWW.Example.org"), "Example.org");
    assert.equal(shortenHost("www.com"), "www.com");
    assert.equal(shortenHost("www..com"), "www..com");
  });

  it("maps empty and blank hostnames to local page", () => {
    assert.equal(LOCAL_PAGE_LABEL, "local page");
    assert.equal(shortenHost(""), "local page");
    assert.equal(shortenHost("   "), "local page");
    assert.equal(shortenHost(null), "local page");
    assert.equal(shortenHost(undefined), "local page");
  });
});

describe("groupTabsByDomain", () => {
  it("clusters by exact unmutated hostname even when shortHost matches", () => {
    const t1 = makeTab(1, "www.github.com", "WWW GitHub");
    const t2 = makeTab(2, "github.com", "Root GitHub");
    const t3 = makeTab(3, "www.github.com", "WWW GitHub 2");
    const t4 = makeTab(4, "", "New Tab");
    const t5 = makeTab(5, "news.ycombinator.com", "HN");

    const clusters = groupTabsByDomain([
      { tabInfo: t1, kept: true },
      { tabInfo: t2, kept: false },
      { tabInfo: t3, kept: false },
      { tabInfo: t4, kept: true },
      { tabInfo: t5, kept: true },
    ]);

    assert.equal(clusters.length, 4);
    assert.deepEqual(
      clusters.map((c) => [c.exactHost, c.shortHost, c.keptCount, c.totalCount]),
      [
        ["www.github.com", "github.com", 1, 2],
        ["github.com", "github.com", 0, 1],
        ["", "local page", 1, 1],
        ["news.ycombinator.com", "news.ycombinator.com", 1, 1],
      ]
    );
    assert.deepEqual(clusters[0].tabs.map((item) => item.tabIdx), [0, 2]);
    assert.equal(t1.hostname, "www.github.com");
    assert.equal(t4.hostname, "");
  });

  it("also accepts raw TabInfo arrays", () => {
    const clusters = groupTabsByDomain([makeTab(1, "docs.rs"), makeTab(2, "docs.rs")]);
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0].keptCount, 2);
    assert.equal(clusters[0].totalCount, 2);
    assert.deepEqual(clusters[0].tabs.map((t) => t.tabIdx), [0, 1]);
  });
});

describe("toggle transitions and prevKeptTabs", () => {
  it("snapshots and restores partial tab selection across group row toggles", () => {
    const { group } = makeSingleGroupState("Research", ["a.com", "b.com", "c.com"]);

    toggleTabInGroup(group, 1);
    assertGroupState(group, true, null, [true, false, true]);

    toggleGroupRow(group);
    assertGroupState(group, false, [true, false, true], [false, false, false]);

    toggleGroupRow(group);
    assertGroupState(group, true, null, [true, false, true]);
  });

  it("enables all tabs when restoring a skipped group without a valid snapshot", () => {
    const { group } = makeSingleGroupState("Dev", ["a.com", "b.com"]);
    group.kept = false;
    group.prevKeptTabs = [false, false];
    for (const t of group.tabs) t.kept = false;

    toggleGroupRow(group);
    assertGroupState(group, true, null, [true, true]);
  });

  it("revives only the clicked domain in a skipped group and clears prevKeptTabs", () => {
    const { group } = makeSingleGroupState("Reading", ["www.a.com", "a.com", "www.a.com"]);

    toggleGroupRow(group);
    assert.equal(group.kept, false);

    assert.equal(toggleDomainInGroup(group, "www.a.com"), true);
    assertGroupState(group, true, null, [true, false, true]);
  });

  it("marks group skipped and clears prevKeptTabs when excluding the last kept domain or tab", () => {
    const { state, group } = makeSingleGroupState("Solo", ["a.com", "b.com"]);

    assert.equal(toggleDomainInGroup(group, "a.com"), true);
    assert.equal(group.kept, true);
    assert.equal(toggleTabInGroup(group, 1), true);
    assertGroupState(group, false, null, [false, false]);
    assert.equal(getExcludedTabs(state).length, 2);
    assert.equal(toggleDomainInGroup(group, "missing.com"), false);
    assert.equal(toggleTabInGroup(group, 99), false);
  });

  it("revives a single tab from a skipped group without reviving sibling tabs", () => {
    const { group } = makeSingleGroupState("Mix", ["a.com", "b.com"]);
    toggleGroupRow(group);

    toggleTabInGroup(group, 1);
    assertGroupState(group, true, null, [false, true]);
  });
});

describe("getKeptBuckets and computePlanStats", () => {
  it("splits failed tabs from tabs that stay in place, including after an exclusion", () => {
    const tabs = [1, 2, 3, 4, 5].map((tabId) => ({ tabId, hostname: `h${tabId}.test` }));
    const state = createPlanState({
      newGroups: [{ name: "Reading", tabs: tabs.slice(0, 2) }],
      skipped: tabs.slice(2), unsorted: tabs.slice(3), mergeFailed: true,
    });
    const subtitle = () => computePlanStats(state, { reviewsRuleChanges: true }).subtitle;
    assert.equal(state.mergeFailed, true);
    assert.equal(subtitle(), "1 group kept (2 tabs), 1 stays in place, 2 failed. Click a site to skip it or save it as a rule.");
    toggleTabInGroup(state.newGroups[0], 0);
    assert.match(subtitle(), /\(1 tab\), 2 stay in place, 2 failed\./);
    assert.deepEqual(buildFilteredPlan(state).skipped, [...tabs.slice(2), tabs[0]]);
  });

  it("returns only active kept buckets with kept tabs only", () => {
    const t1 = makeTab(1, "github.com");
    const t2 = makeTab(2, "gitlab.com");
    const t3 = makeTab(3, "docs.rs");
    const state = createPlanState({
      newGroups: [
        { name: "NewA", tabs: [t1, t2] },
        { name: "NewSkipped", tabs: [makeTab(4, "x.com")] },
      ],
      assignedToExisting: [{ tabInfo: t3, groupName: "Dev", similarity: 0.9 }],
    });
    toggleTabInGroup(state.newGroups[0], 1);
    toggleGroupRow(state.newGroups[1]);

    assert.deepEqual(getKeptBuckets(state), [
      { name: "NewA", tabs: [t1] },
      { name: "Dev", tabs: [t3] },
    ]);
    assert.deepEqual(getExcludedTabs(state).map((t) => t.id), [2, 4]);
    assert.deepEqual(getPendingTabs(state).map((t) => t.id), [2, 4]);
  });

  it("excludes live non-rule groups and already-known rule domains from savedExistingCount", () => {
    const state = createPlanState({
      newGroups: [{ name: "Fresh", tabs: [makeTab(1, "fresh.example")] }],
      assignedToExisting: [
        { tabInfo: makeTab(2, "github.com"), groupName: "Dev" },
        { tabInfo: makeTab(3, "gitlab.com"), groupName: "Dev" },
        { tabInfo: makeTab(4, "GITLAB.COM"), groupName: "Dev" },
        { tabInfo: makeTab(5, ""), groupName: "Dev" },
        { tabInfo: makeTab(6, "news.ycombinator.com"), groupName: "LiveWorkspaceGroup" },
      ],
      rulePatches: [
        {
          groupName: "Dev",
          titleTerms: [
            { term: "pull request" },
            { term: "issue", skipped: true },
          ],
        },
      ],
      skipped: [makeTab(7, "other.example")],
    });

    const stats = computePlanStats(state, {
      savesNewRules: true,
      savesExistingDomains: true,
      ruleNameSet: new Set(["Dev"]),
      rules: [{ name: "Dev", domains: ["github.com"] }],
    });

    assert.equal(stats.keptNew, 1);
    assert.equal(stats.keptExisting, 2);
    assert.equal(stats.savedExistingCount, 1);
    assert.equal(stats.keptGroups, 3);
    assert.equal(stats.keptTabs, 6);
    assert.equal(stats.keptTerms, 1);
    assert.equal(stats.excludedCount, 0);
    assert.equal(stats.pendingForReassign, 1);
    assert.equal(stats.footerMeta, "Saves 1 rule, 1 site, 1 keyword");
    assert.equal(
      stats.subtitle,
      "3 groups kept (6 tabs), 1 tab stays in place. Also saves 1 new rule, 1 site, and 1 title keyword.",
    );
    assert.equal(stats.canApply, true);
  });

  it("counts unique non-empty hostnames when ruleNameSet is supplied without rules array", () => {
    const state = createPlanState({
      assignedToExisting: [
        { tabInfo: makeTab(1, "a.example"), groupName: "Saved" },
        { tabInfo: makeTab(2, "a.example"), groupName: "Saved" },
        { tabInfo: makeTab(3, "b.example"), groupName: "Saved" },
        { tabInfo: makeTab(4, "c.example"), groupName: "UnsavedLiveGroup" },
      ],
    });

    const stats = computePlanStats(state, {
      savesNewRules: false,
      savesExistingDomains: true,
      ruleNameSet: new Set(["Saved"]),
    });

    assert.equal(stats.savedExistingCount, 2);
    assert.equal(stats.footerMeta, "Saves 2 sites");
    assert.match(stats.subtitle, /Also saves 2 sites\.$/);
  });

  it("does not count live existing groups when neither ruleNameSet nor rules is given", () => {
    const state = createPlanState({
      assignedToExisting: [{ tabInfo: makeTab(1, "a.example"), groupName: "Live" }],
    });

    const stats = computePlanStats(state, {
      savesNewRules: false,
      savesExistingDomains: true,
    });

    assert.equal(stats.savedExistingCount, 0);
    assert.equal(stats.footerMeta, "No rules changed");
    assert.equal(stats.subtitle, "1 group kept (1 tab), 0 tabs stay in place. No saved rules will change.");
  });

  it("handles empty plans, all-skipped plans, and title-term-only apply labels", () => {
    const empty = computePlanStats(createPlanState({}));
    assert.equal(empty.footerMeta, "No changes to apply");
    assert.equal(empty.subtitle, "No eligible tabs needed grouping.");
    assert.equal(empty.canApply, false);

    const skippedState = createPlanState({
      newGroups: [{ name: "Drop", tabs: [makeTab(1, "a.com")] }],
    });
    toggleGroupRow(skippedState.newGroups[0]);
    const allSkipped = computePlanStats(skippedState, { savesNewRules: true });
    assert.equal(allSkipped.footerMeta, "No rules changed");
    assert.equal(allSkipped.canApply, false);

    const termsOnlyState = createPlanState({
      rulePatches: [{ groupName: "Dev", titleTerms: [{ term: "docs" }, { term: "api" }] }],
    });
    const termsOnly = computePlanStats(termsOnlyState);
    assert.equal(termsOnly.footerMeta, "Saves 2 keywords");
    assert.equal(termsOnly.canApply, true);
  });
});

describe("buildFilteredPlan and applyReassignResult", () => {
  it("flows excluded tabs and skipped groups into skipped and preserves rule similarity", () => {
    const t1 = makeTab(1, "a.com");
    const t2 = makeTab(2, "b.com");
    const t3 = makeTab(3, "c.com");
    const t4 = makeTab(4, "d.com");
    const t5 = makeTab(5, "e.com");
    const state = createPlanState({
      newGroups: [{ name: "NewA", tabs: [t1, t2] }],
      assignedToExisting: [
        { tabInfo: t3, groupName: "Dev", similarity: 0.88 },
        { tabInfo: t4, groupName: "OldSkipped", similarity: 0.7 },
      ],
      rulePatches: [
        { groupName: "Dev", titleTerms: [{ term: "keep" }, { term: "drop", skipped: true }] },
        { groupName: "Empty", titleTerms: [{ term: "gone", skipped: true }] },
      ],
      skipped: [t5],
    });
    toggleTabInGroup(state.newGroups[0], 1);
    toggleGroupRow(state.existingGroups[1]);

    const out = buildFilteredPlan(state);
    assert.deepEqual(out.newGroups, [{ name: "NewA", tabs: [t1] }]);
    assert.deepEqual(out.assignedToExisting, [{ tabInfo: t3, groupName: "Dev", similarity: 0.88 }]);
    assert.deepEqual(out.rulePatches, [{ groupName: "Dev", kept: true, titleTerms: [{ term: "keep", skipped: false }] }]);
    assert.deepEqual(out.skipped.map((t) => t.id), [5, 2, 4]);
  });

  it("deduplicates reassigned tabs out of original kept and skipped groups and clears rulePatches", () => {
    const t1 = makeTab(1, "a.com");
    const t2 = makeTab(2, "b.com");
    const t3 = makeTab(3, "c.com");
    const state = createPlanState({
      newGroups: [
        { name: "Alpha", tabs: [t1, t2] },
        { name: "Dropped", tabs: [t3] },
      ],
      rulePatches: [{ groupName: "Dev", titleTerms: [{ term: "alpha" }] }],
    });
    toggleTabInGroup(state.newGroups[0], 1);
    toggleGroupRow(state.newGroups[1]);

    const res = applyReassignResult(
      state,
      {
        newGroups: [
          { name: "Beta", tabs: [t2, t3] },
          { name: "Duplicate", tabs: [t2] },
        ],
        skipped: [t3],
      },
      "new"
    );

    assert.deepEqual(res, { placed: 2, skipped: 0, hadTitleProposals: true });
    assert.deepEqual(state.rulePatches, []);
    assert.deepEqual(state.skipped, []);
    assert.deepEqual(
      state.newGroups.map((g) => [g.name, g.kept, g.tabs.map((t) => t.tabInfo.id)]),
      [
        ["Alpha", true, [1]],
        ["Beta", true, [2, 3]],
      ]
    );
  });

  it("routes planned assignments into kept buckets and falls back unmatched tabs to skipped", () => {
    const t1 = makeTab(1, "a.com");
    const t2 = makeTab(2, "b.com");
    const t3 = makeTab(3, "c.com");
    const state = createPlanState({
      newGroups: [{ name: "Docs", tabs: [t1, t2] }],
      skipped: [t3],
    });
    toggleTabInGroup(state.newGroups[0], 1);

    const res = applyReassignResult(
      state,
      {
        assignments: [
          { tabInfo: t2, groupName: "docs" },
          { tabInfo: t3, groupName: "NotKept" },
        ],
        skipped: [],
      },
      "planned"
    );

    assert.deepEqual(res, { placed: 1, skipped: 1, hadTitleProposals: false });
    assert.deepEqual(state.newGroups[0].tabs.map((t) => t.tabInfo.id), [1, 2]);
    assert.deepEqual(state.skipped.map((t) => t.id), [3]);
  });

  it("routes existing assignments by tab reference/id without duplicating entries", () => {
    const sharedObj = { id: "tab-obj" };
    const t1 = { id: 10, tab: sharedObj, hostname: "a.com", title: "A" };
    const t1Clone = { id: 10, tab: sharedObj, hostname: "a.com", title: "A" };
    const state = createPlanState({
      newGroups: [{ name: "Temp", tabs: [t1] }],
      assignedToExisting: [{ tabInfo: makeTab(20, "b.com"), groupName: "Dev" }],
    });
    toggleGroupRow(state.newGroups[0]);

    const res = applyReassignResult(
      state,
      {
        assignments: [{ tabInfo: t1Clone, groupName: "dev" }],
        skipped: [],
      },
      "existing"
    );

    assert.deepEqual(res, { placed: 1, skipped: 0, hadTitleProposals: false });
    assert.equal(state.newGroups.length, 0);
    assert.equal(state.existingGroups.length, 1);
    assert.deepEqual(state.existingGroups[0].tabs.map((t) => t.tabInfo.id), [20, 10]);
  });
});

describe("computePlanStats saved rules", () => {
  it("counts only web hosts", () => {
    const tab = (url) => ({ url, hostname: "abc.local" });
    const state = createPlanState({
      newGroups: [{ name: "Tools", tabs: [tab("moz-extension://abc.local/p")] }],
      assignedToExisting: [{ groupName: "Dev", tabInfo: tab("chrome://abc.local/p") }],
    });
    const stats = computePlanStats(state, {
      savesNewRules: true, savesExistingDomains: true, rules: [{ name: "Dev", domains: [] }],
    });
    assert.equal(stats.savedExistingCount, 0);
    assert.equal(stats.footerMeta, "No rules changed");
  });
});
