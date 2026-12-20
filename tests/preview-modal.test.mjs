import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { CONFIG, bgForName, buildGradientCss } from "../modules/config.mjs";
import {
  DEFAULT_AI_EXISTING_BEHAVIOR,
  DEFAULT_AI_NEW_GROUP_BEHAVIOR,
} from "../modules/ai-engine-fields.mjs";
import { handleOrganizeClick, resetActiveRunForTests } from "../modules/click-handler.mjs";
import { showPreviewModal } from "../modules/preview-modal.mjs";
import { createDeferred, createFakeZenEnv } from "./helpers/fake-gbrowser.mjs";
import { installMockServices } from "./helpers/mock-prefs.mjs";

const makeTab = (id, hostname, title = `Tab ${id}`) => ({
  tabId: id,
  hostname,
  title,
  url: hostname ? `https://${hostname}/${id}` : `about:blank`,
});

const makeEvent = (type, extra = {}) => {
  const evt = {
    type,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
    ...extra,
  };
  return evt;
};

const setupModalEnv = (t, { innerWidth = 1280, prefs = {} } = {}) => {
  const env = createFakeZenEnv({ workspaces: ["ws-a"], activeWorkspace: "ws-a" });
  const restoreEnv = env.install();
  t.after(restoreEnv);

  const prevServices = globalThis.Services;
  globalThis.Services = {
    prefs: {
      getStringPref: (key, fallback = "") => (key in prefs ? String(prefs[key]) : fallback),
      getBoolPref: (key, fallback = false) => (key in prefs ? Boolean(prefs[key]) : fallback),
    },
  };
  t.after(() => {
    if (prevServices === undefined) delete globalThis.Services;
    else globalThis.Services = prevServices;
  });

  const winListeners = new Map();
  env.window.innerWidth = innerWidth;
  env.window.addEventListener = (type, fn) => {
    if (!winListeners.has(type)) winListeners.set(type, []);
    winListeners.get(type).push(fn);
  };
  env.window.removeEventListener = (type, fn) => {
    const list = winListeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  };
  env.window.dispatchEvent = (evt) => {
    for (const fn of [...(winListeners.get(evt.type) || [])]) fn(evt);
  };

  let closedCount = 0;
  const origCreate = env.document.createElementNS.bind(env.document);
  const rectByEl = new WeakMap();
  env.document.createElementNS = (ns, tag) => {
    const el = origCreate(ns, tag);
    el.focus = () => {};
    el.getBoundingClientRect = () =>
      rectByEl.get(el) || { left: 100, top: 200, right: 220, bottom: 228, width: 120, height: 28 };
    if (tag === "dialog") {
      el.showModal = () => {
        el.open = true;
      };
      el.close = () => {
        el.open = false;
        closedCount++;
      };
    }
    return el;
  };

  const setRect = (el, rect) => {
    rectByEl.set(el, rect);
  };
  const getDialog = () => env.document.querySelector("dialog");
  const getClosedCount = () => closedCount;
  const getWinListenerCount = (type) => (winListeners.get(type) || []).length;

  return { env, setRect, getDialog, getClosedCount, getWinListenerCount };
};

const click = (el) => {
  const evt = makeEvent("click", { target: el });
  el.dispatchEvent(evt);
  return evt;
};

const findBtnByText = (root, text) =>
  root.querySelectorAll("button").find((b) => b.textContent === text);

const hasNestedButton = (root) => {
  for (const btn of root.querySelectorAll("button")) {
    let cur = btn.parentNode;
    while (cur) {
      if (cur.tagName === "button") return true;
      cur = cur.parentNode;
    }
  }
  return false;
};

const collectText = (el) => {
  if (!el) return "";
  const own = el.textContent || "";
  const children = (el.children || []).map(collectText).join(" ");
  return `${own} ${children}`.replace(/\s+/g, " ").trim();
};

const findDomainPill = (dialog, exactHost) =>
  dialog
    .querySelectorAll("[data-pm-toggle-domain]")
    .find((el) => el.getAttribute("data-pm-toggle-domain") === exactHost);

const findGroupToggle = (dialog, name) =>
  dialog
    .querySelectorAll("[data-pm-toggle-group]")
    .find((el) => el.getAttribute("data-pm-toggle-group") === name);

const makeGroupPlan = (name, tabs, extra = {}) => ({
  newGroups: [{ name, tabs }],
  assignedToExisting: [],
  rulePatches: [],
  skipped: [],
  ...extra,
});

const openDefaultModal = (plan, opts = {}) =>
  showPreviewModal({
    plan,
    rules: [],
    existingBehavior: "transient",
    newGroupBehavior: "auto-add",
    ...opts,
  });

const assertTooltipHidden = (tooltip) => {
  assert.equal(tooltip.classList.contains("is-visible"), false);
};

const assertCleanAbort = (getDialog, getWinListenerCount) => {
  assert.equal(getDialog(), null);
  assert.equal(getWinListenerCount("resize"), 0);
};

const applyAndExpectGroupIds = async (dialog, promise, wantIds, wantSkipped) => {
  click(dialog.querySelector(".zao-preview-btn-apply"));
  const result = await promise;
  assert.equal(result.newGroups.length, 1);
  assert.deepEqual(
    result.newGroups[0].tabs.map((tab) => tab.tabId),
    wantIds,
  );
  assert.equal(result.skipped.length, wantSkipped);
  return result;
};

describe("showPreviewModal structure and accessibility", () => {
  it("renders zero nested buttons and zero native title attributes on tooltipped pills", async (t) => {
    const { getDialog } = setupModalEnv(t);
    const plan = {
      newGroups: [
        {
          name: "Reading",
          tabs: [
            makeTab(1, "news.ycombinator.com", "HN Frontpage"),
            makeTab(2, "news.ycombinator.com", "HN Show"),
            makeTab(3, "", "Blank Note"),
          ],
        },
      ],
      assignedToExisting: [
        { tabInfo: makeTab(4, "github.com", "PR 1"), groupName: "Dev" },
      ],
      rulePatches: [
        {
          groupName: "Dev",
          titleTerms: [{ term: "pull request", warning: "Too broad" }],
        },
      ],
      skipped: [makeTab(5, "example.org", "Solo")],
    };

    const promise = showPreviewModal({
      plan,
      rules: [{ name: "Dev", color: "blue", domains: ["docs.github.com"] }],
      existingBehavior: "always-add",
      newGroupBehavior: "auto-add",
    });

    const dialog = getDialog();
    assert.ok(dialog);
    assert.equal(hasNestedButton(dialog), false);

    // Every tooltipped domain pill has zero native title attribute.
    const tooltipped = dialog.querySelectorAll("[data-pm-tooltip-key]");
    assert.ok(tooltipped.length >= 4);
    for (const pill of tooltipped) {
      assert.equal(pill.hasAttribute("title"), false);
      assert.equal(pill.getAttribute("title"), null);
    }

    // Also verify Show titles renders .pm-tab-list BELOW domain pills with zero nested buttons.
    const showTitlesBtn = dialog.querySelector("#pmShowTitlesBtn");
    assert.equal(showTitlesBtn.textContent, "Show titles");
    click(showTitlesBtn);
    assert.equal(showTitlesBtn.textContent, "Hide titles");
    assert.ok(dialog.querySelector(".pm-pill-strip"), "domain pills remain visible when Show titles is ON");
    assert.ok(dialog.querySelector(".pm-tab-list"), "tab list renders below domain pills");
    assert.equal(hasNestedButton(dialog), false);

    // Exact Cancel label closes dialog with null.
    const cancelBtn = findBtnByText(dialog, "Cancel");
    assert.ok(cancelBtn);
    click(cancelBtn);
    assert.equal(await promise, null);
  });

  it("renders title chips with [T], warning mark, and deduplicated .pm-warn-helper", async (t) => {
    const { getDialog } = setupModalEnv(t);
    const plan = {
      newGroups: [],
      assignedToExisting: [],
      rulePatches: [
        {
          groupName: "Dev",
          titleTerms: [
            { term: "docs", warning: "Very common word" },
            { term: "guide", warning: "Very common word." },
            { term: "api" },
          ],
        },
      ],
      skipped: [],
    };

    const promise = showPreviewModal({
      plan,
      rules: [{ name: "Dev", color: "purple" }],
      existingBehavior: "always-add",
      newGroupBehavior: "auto-add",
    });

    const dialog = getDialog();
    const titleChips = dialog.querySelectorAll(".zao-preview-title-chip");
    assert.equal(titleChips.length, 3);
    assert.equal(titleChips[0].querySelector(".zao-pill-kind")?.textContent, "T");
    assert.equal(titleChips[0].classList.contains("is-warn"), true);
    assert.equal(titleChips[0].querySelector(".chip-warn-mark")?.textContent, "!");
    assert.equal(titleChips[2].classList.contains("is-warn"), false);

    // Deduplicated warning helper appears once below the chip row.
    let helpers = dialog.querySelectorAll(".pm-warn-helper");
    assert.equal(helpers.length, 1);
    assert.equal(helpers[0].textContent, "Very common word.");

    // Excluding both warned terms hides the helper.
    click(dialog.querySelectorAll(".zao-preview-title-chip")[0]);
    click(dialog.querySelectorAll(".zao-preview-title-chip")[1]);
    helpers = dialog.querySelectorAll(".pm-warn-helper");
    assert.equal(helpers.length, 0);

    // Only 1 active title term left -> Apply (1 title term).
    const applyBtn = dialog.querySelector(".zao-preview-btn-apply");
    assert.equal(applyBtn.textContent, "Apply (1 title term)");
    click(applyBtn);

    const result = await promise;
    assert.equal(result.rulePatches.length, 1);
    assert.deepEqual(
      result.rulePatches[0].titleTerms.map((term) => term.term),
      ["api"],
    );
  });
});

describe("showPreviewModal exact-hostname toggling and Show titles", () => {
  it("clusters and toggles by exact hostname, preserves news. and local page, and tracks partial/revive/restore", async (t) => {
    const { getDialog } = setupModalEnv(t);
    const plan = makeGroupPlan("Mixed", [
      makeTab(1, "www.example.com", "WWW 1"),
      makeTab(2, "m.example.com", "Mobile 1"),
      makeTab(3, "news.ycombinator.com", "HN 1"),
      makeTab(4, "news.ycombinator.com", "HN 2"),
      makeTab(5, "", "Scratch"),
    ]);

    const promise = openDefaultModal(plan);

    const dialog = getDialog();

    // Distinct hosts that shorten alike remain separate pills.
    const wwwPill = findDomainPill(dialog, "www.example.com");
    const mobilePill = findDomainPill(dialog, "m.example.com");
    const hnPill = findDomainPill(dialog, "news.ycombinator.com");
    const localPill = findDomainPill(dialog, "");
    assert.ok(wwwPill);
    assert.ok(mobilePill);
    assert.ok(hnPill);
    assert.ok(localPill);
    assert.equal(wwwPill.querySelector(".pm-pill-label")?.textContent, "example.com");
    assert.equal(mobilePill.querySelector(".pm-pill-label")?.textContent, "example.com");
    assert.equal(hnPill.querySelector(".pm-pill-label")?.textContent, "news.ycombinator.com");
    assert.equal(localPill.querySelector(".pm-pill-label")?.textContent, "local page");
    assert.equal(hnPill.querySelector(".chip-mult")?.textContent, "×2");
    assert.equal(hnPill.querySelector(".chip-mult")?.hasAttribute("data-partial"), false);

    // Exclude one HN tab via Show titles -> partial kept/total badge + data-partial="true".
    click(dialog.querySelector("#pmShowTitlesBtn"));
    const tabBtns = dialog.querySelectorAll("[data-pm-toggle-tab]");
    assert.equal(tabBtns.length, 5);
    assert.equal(tabBtns[2].getAttribute("aria-pressed"), "true");
    click(tabBtns[2]);

    // Verify excluded tab aria-pressed flips, then collapse back to domain pills.
    assert.equal(dialog.querySelectorAll("[data-pm-toggle-tab]")[2].getAttribute("aria-pressed"), "false");
    click(dialog.querySelector("#pmShowTitlesBtn"));

    const hnMult = findDomainPill(dialog, "news.ycombinator.com").querySelector(".chip-mult");
    assert.equal(hnMult.textContent, "1/2");
    assert.equal(hnMult.getAttribute("data-partial"), "true");

    // Toggle group row OFF snapshots prevKeptTabs; toggling ON restores exact partial selection.
    click(findGroupToggle(dialog, "Mixed"));
    assert.equal(findGroupToggle(dialog, "Mixed").getAttribute("aria-pressed"), "false");
    assert.equal(dialog.querySelector(".zao-preview-btn-apply").textContent, "Apply (0 groups)");
    assert.equal(dialog.querySelector(".zao-preview-btn-apply").disabled, true);

    click(findGroupToggle(dialog, "Mixed"));
    assert.equal(findGroupToggle(dialog, "Mixed").getAttribute("aria-pressed"), "true");
    const restoredHnMult = findDomainPill(dialog, "news.ycombinator.com").querySelector(".chip-mult");
    assert.equal(restoredHnMult.textContent, "1/2");
    assert.equal(restoredHnMult.getAttribute("data-partial"), "true");

    // Skip the group again, then revive only the local page domain pill inside the skipped group.
    click(findGroupToggle(dialog, "Mixed"));
    assert.equal(findGroupToggle(dialog, "Mixed").getAttribute("aria-pressed"), "false");
    click(findDomainPill(dialog, ""));

    assert.equal(findGroupToggle(dialog, "Mixed").getAttribute("aria-pressed"), "true");
    assert.equal(findDomainPill(dialog, "").getAttribute("aria-pressed"), "true");
    assert.equal(findDomainPill(dialog, "news.ycombinator.com").getAttribute("aria-pressed"), "false");
    assert.equal(findDomainPill(dialog, "www.example.com").getAttribute("aria-pressed"), "false");

    await applyAndExpectGroupIds(dialog, promise, [5], 4);
  });
});

describe("showPreviewModal tooltip and Escape-first dismissal", () => {
  it("mounts .pm-tooltip inside <dialog>, clamps position, and dismisses tooltip on first Escape before closing on second Escape", async (t) => {
    const { getDialog, setRect, getClosedCount, getWinListenerCount } = setupModalEnv(t, {
      innerWidth: 400,
    });
    const plan = makeGroupPlan("Work", [
      makeTab(1, "docs.rs", "Crate A"),
      makeTab(2, "docs.rs", "Crate B"),
    ]);

    const promise = openDefaultModal(plan);

    const dialog = getDialog();
    const tooltip = dialog.querySelector(".pm-tooltip");
    assert.ok(tooltip);
    assert.equal(tooltip.parentNode, dialog);
    assert.equal(tooltip.getAttribute("role"), "tooltip");
    assert.equal(tooltip.getAttribute("aria-hidden"), "true");

    // Near right + top edge triggers horizontal clamp and flip below anchor.
    const pill = findDomainPill(dialog, "docs.rs");
    setRect(pill, { left: 360, top: 20, right: 430, bottom: 44, width: 70, height: 24 });
    setRect(tooltip, { left: 0, top: 0, right: 200, bottom: 80, width: 200, height: 80 });

    pill.dispatchEvent(makeEvent("pointerenter"));
    assert.equal(tooltip.classList.contains("is-visible"), true);
    assert.equal(tooltip.getAttribute("aria-hidden"), "false");
    assert.equal(tooltip.querySelector(".pm-tooltip-host")?.textContent, "docs.rs");
    assert.equal(tooltip.querySelectorAll(".pm-tooltip-item").length, 2);
    assert.equal(tooltip.style.getPropertyValue("left"), "192px");
    assert.equal(tooltip.style.getPropertyValue("top"), "52px");

    // First Escape keydown dismisses tooltip without closing dialog.
    const esc1 = makeEvent("keydown", { key: "Escape" });
    dialog.dispatchEvent(esc1);
    assert.equal(esc1.defaultPrevented, true);
    assert.equal(esc1.propagationStopped, true);
    assert.equal(tooltip.classList.contains("is-visible"), false);
    assert.equal(tooltip.getAttribute("aria-hidden"), "true");
    assert.equal(getClosedCount(), 0);

    // Focus opens tooltip; cancel event also dismisses tooltip first before closing dialog.
    pill.dispatchEvent(makeEvent("focus"));
    assert.equal(tooltip.classList.contains("is-visible"), true);
    const cancel1 = makeEvent("cancel");
    dialog.dispatchEvent(cancel1);
    assert.equal(cancel1.defaultPrevented, true);
    assert.equal(tooltip.classList.contains("is-visible"), false);
    assert.equal(getClosedCount(), 0);

    // Pointerleave/blur/scroll/resize also dismiss tooltip cleanly.
    pill.dispatchEvent(makeEvent("pointerenter"));
    assert.equal(tooltip.classList.contains("is-visible"), true);
    pill.dispatchEvent(makeEvent("pointerleave"));
    assertTooltipHidden(tooltip);

    pill.dispatchEvent(makeEvent("focus"));
    assert.equal(tooltip.classList.contains("is-visible"), true);
    pill.dispatchEvent(makeEvent("blur"));
    assertTooltipHidden(tooltip);

    pill.dispatchEvent(makeEvent("focus"));
    assert.equal(tooltip.classList.contains("is-visible"), true);
    dialog.dispatchEvent(makeEvent("scroll"));
    assertTooltipHidden(tooltip);

    assert.equal(getWinListenerCount("resize"), 1);

    // Second Escape (cancel with tooltip hidden) closes dialog and resolves null.
    const cancel2 = makeEvent("cancel");
    dialog.dispatchEvent(cancel2);
    assert.equal(cancel2.defaultPrevented, true);
    assert.equal(await promise, null);
    assert.equal(getClosedCount(), 1);
    assert.equal(getWinListenerCount("resize"), 0);
  });
});

describe("showPreviewModal live non-rule groups and footer labels", () => {
  it("renders neutral dot for live non-rule group and excludes it from saved domain count", async (t) => {
    const { getDialog } = setupModalEnv(t, {
      prefs: { [CONFIG.GRADIENT_STYLE_PREF]: "left-right" },
    });
    const plan = {
      newGroups: [],
      assignedToExisting: [
        { tabInfo: makeTab(1, "alpha.example", "Alpha"), groupName: "Live Only" },
        { tabInfo: makeTab(2, "beta.example", "Beta"), groupName: "Saved Rule" },
      ],
      rulePatches: [],
      skipped: [],
    };

    const promise = showPreviewModal({
      plan,
      rules: [{ name: "Saved Rule", color: "blue", color2: "cyan", domains: [] }],
      existingBehavior: "always-add",
      newGroupBehavior: "auto-add",
    });

    const dialog = getDialog();
    const liveToggle = findGroupToggle(dialog, "Live Only");
    const savedToggle = findGroupToggle(dialog, "Saved Rule");
    assert.equal(liveToggle.querySelector(".pm-rule-dot")?.classList.contains("is-neutral"), true);
    const savedBadge = savedToggle.querySelector(".pm-rule-badge-mini");
    assert.ok(savedBadge, "Saved Rule renders 18x18 mini rule badge");
    assert.match(savedBadge.style.getPropertyValue("background"), /linear-gradient/);

    // Only Saved Rule contributes to saved domains (1 domain, not 2).
    assert.equal(dialog.querySelector(".pm-footer-meta")?.textContent, "Saves 1 domain");
    assert.equal(dialog.querySelector(".zao-preview-btn-apply")?.textContent, "Apply (2 groups)");

    // Skipping Saved Rule leaves only the live non-rule group -> "No rules changed".
    click(savedToggle);
    assert.equal(dialog.querySelector(".pm-footer-meta")?.textContent, "No rules changed");
    assert.equal(dialog.querySelector(".zao-preview-btn-apply")?.textContent, "Apply (1 group)");

    click(findBtnByText(dialog, "Cancel"));
    assert.equal(await promise, null);
  });

  it("handles empty plan state with Apply label and disabled button", async (t) => {
    const { getDialog } = setupModalEnv(t);
    const promise = showPreviewModal({
      plan: { newGroups: [], assignedToExisting: [], rulePatches: [], skipped: [] },
      rules: [],
    });

    const dialog = getDialog();
    assert.match(collectText(dialog.querySelector(".pm-empty")), /The AI found nothing to group\./);
    assert.equal(dialog.querySelector(".pm-footer-meta")?.textContent, "No changes to apply");
    const applyBtn = dialog.querySelector(".zao-preview-btn-apply");
    assert.equal(applyBtn.textContent, "Apply");
    assert.equal(applyBtn.disabled, true);
    assert.equal(dialog.querySelector(".pm-reassign-bar").hidden, true);

    click(findBtnByText(dialog, "Cancel"));
    assert.equal(await promise, null);
  });
});

describe("showPreviewModal contextual Re-assign bar", () => {
  it("disables unavailable callbacks and disables Planned groups when no kept buckets exist", async (t) => {
    const { getDialog } = setupModalEnv(t);
    const plan = {
      newGroups: [{ name: "KeepMe", tabs: [makeTab(1, "one.test", "One")] }],
      assignedToExisting: [],
      rulePatches: [],
      skipped: [makeTab(2, "two.test", "Two")],
    };

    const promise = showPreviewModal({
      plan,
      rules: [],
      // Simulate Local AI where only onReassignToNew is available.
      onReassignToNew: async () => ({ newGroups: [], skipped: [] }),
    });

    const dialog = getDialog();
    const plannedBtn = dialog.querySelector('[data-pm-reassign="planned"]');
    const existingBtn = dialog.querySelector('[data-pm-reassign="existing"]');
    const newBtn = dialog.querySelector('[data-pm-reassign="new"]');
    assert.equal(plannedBtn.textContent, "Planned groups");
    assert.equal(existingBtn.textContent, "Existing groups");
    assert.equal(newBtn.textContent, "New groups");
    assert.equal(plannedBtn.disabled, true);
    assert.equal(existingBtn.disabled, true);
    assert.equal(newBtn.disabled, false);
    assert.equal(dialog.querySelector(".pm-reassign-note").hidden, true);

    click(findBtnByText(dialog, "Cancel"));
    assert.equal(await promise, null);

    // Even when onAssignToPlanned is provided, skipping the only group disables Planned groups.
    const promise2 = showPreviewModal({
      plan,
      rules: [],
      onAssignToPlanned: async () => ({ assignments: [], skipped: [] }),
      onAssignToExisting: async () => ({ assignments: [], skipped: [] }),
      onReassignToNew: async () => ({ newGroups: [], skipped: [] }),
    });
    const dialog2 = getDialog();
    assert.equal(dialog2.querySelector('[data-pm-reassign="planned"]').disabled, false);
    click(findGroupToggle(dialog2, "KeepMe"));
    assert.equal(dialog2.querySelector('[data-pm-reassign="planned"]').disabled, true);
    assert.equal(dialog2.querySelector('[data-pm-reassign="existing"]').disabled, false);
    assert.equal(dialog2.querySelector('[data-pm-reassign="new"]').disabled, false);

    click(findBtnByText(dialog2, "Cancel"));
    assert.equal(await promise2, null);
  });

  it("shows pre-click note, passes excluded tabs in pendingTabs, deduplicates, and announces cleared proposals", async (t) => {
    const { getDialog } = setupModalEnv(t);
    const tabA = makeTab(1, "alpha.test", "Alpha");
    const tabB = makeTab(2, "beta.test", "Beta");
    const tabSkip = makeTab(3, "gamma.test", "Gamma");
    const plan = {
      newGroups: [{ name: "Group A", tabs: [tabA, tabB] }],
      assignedToExisting: [],
      rulePatches: [
        {
          groupName: "Group A",
          titleTerms: [{ term: "alpha" }],
        },
      ],
      skipped: [tabSkip],
    };

    const deferred = createDeferred();
    let seenPending = null;
    let seenBuckets = null;
    const promise = showPreviewModal({
      plan,
      rules: [],
      onAssignToPlanned: (pending, buckets) => {
        seenPending = pending;
        seenBuckets = buckets;
        return deferred.promise;
      },
    });

    const dialog = getDialog();
    // Note is visible BEFORE clicking Re-assign whenever rulePatches exist.
    assert.equal(dialog.querySelector(".pm-reassign-note").hidden, false);
    assert.equal(
      dialog.querySelector(".pm-reassign-note").textContent,
      "Re-assigning clears pending title proposals.",
    );

    // Exclude tabB so pendingTabs includes BOTH excluded tabB and skipped tabSkip.
    click(findDomainPill(dialog, "beta.test"));
    assert.equal(
      dialog.querySelector(".pm-reassign-label").textContent,
      "Try sorting 2 ungrouped tabs into:",
    );

    // Re-assign bar is mounted inside the scrollable Ungrouped section.
    const ungroupedSec = dialog.querySelector(".zao-preview-skipped");
    assert.ok(ungroupedSec.querySelector(".pm-reassign-bar"));

    const plannedBtn = dialog.querySelector('[data-pm-reassign="planned"]');
    const existingBtn = dialog.querySelector('[data-pm-reassign="existing"]');
    const newBtn = dialog.querySelector('[data-pm-reassign="new"]');
    click(plannedBtn);
    assert.equal(plannedBtn.disabled, true);
    assert.equal(existingBtn.disabled, true);
    assert.equal(newBtn.disabled, true);
    // Spin ONLY the clicked button; siblings keep their labels.
    assert.equal(plannedBtn.classList.contains("is-busy"), true);
    assert.ok(plannedBtn.querySelector(".zao-spinner"));
    assert.match(collectText(plannedBtn), /Sorting\.\.\./);
    assert.equal(existingBtn.querySelector(".zao-spinner"), null);
    assert.equal(existingBtn.textContent, "Existing groups");
    assert.equal(newBtn.querySelector(".zao-spinner"), null);
    assert.equal(newBtn.textContent, "New groups");
    assert.deepEqual(
      seenPending.map((tab) => tab.tabId),
      [2, 3],
    );
    assert.deepEqual(
      seenBuckets.map((b) => b.name),
      ["Group A"],
    );

    deferred.resolve({
      assignments: [
        { tabInfo: tabB, groupName: "Group A" },
        { tabInfo: tabSkip, groupName: "Group A" },
      ],
      skipped: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(
      dialog.querySelector(".pm-live-status").textContent,
      "Sorted 2 tabs. Cleared pending title proposals.",
    );
    assert.equal(dialog.querySelector(".pm-reassign-bar").hidden, true);
    assert.equal(dialog.querySelector(".pm-reassign-note").hidden, true);

    const result = await applyAndExpectGroupIds(dialog, promise, [1, 2, 3], 0);
    assert.equal(result.rulePatches.length, 0);
  });
});

describe("showPreviewModal AbortSignal", () => {
  it("handles pre-abort and mid-open abort with listener cleanup", async (t) => {
    const { getDialog, getClosedCount, getWinListenerCount } = setupModalEnv(t);
    const plan = makeGroupPlan("Test", [makeTab(1, "a.test")]);

    const pre = new AbortController();
    pre.abort();
    assert.equal(await showPreviewModal({ plan, signal: pre.signal }), null);
    assertCleanAbort(getDialog, getWinListenerCount);

    const mid = new AbortController();
    const promise = showPreviewModal({ plan, signal: mid.signal });
    assert.ok(getDialog());
    assert.equal(getWinListenerCount("resize"), 1);
    mid.abort();
    assert.equal(await promise, null);
    assertCleanAbort(getDialog, getWinListenerCount);
    assert.equal(getClosedCount(), 1);
  });
});

describe("handleOrganizeClick -> showPreviewModal integration", () => {
  it("forwards rules and Review & Learn behaviors so footer meta and rule dots render live state", async (t) => {
    const env = createFakeZenEnv({ workspaces: ["ws-a"], activeWorkspace: "ws-a" });
    const restoreEnv = env.install();
    const { restore: restoreServices } = installMockServices({
      [CONFIG.AI_ENGINE_PREF]: "ollama",
      [CONFIG.AI_OLLAMA_HOST_PREF]: "http://127.0.0.1:11434",
      [CONFIG.AI_OLLAMA_MODEL_PREF]: "test-model",
      [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: DEFAULT_AI_NEW_GROUP_BEHAVIOR,
      [CONFIG.AI_EXISTING_BEHAVIOR_PREF]: DEFAULT_AI_EXISTING_BEHAVIOR,
      [CONFIG.GRADIENT_STYLE_PREF]: "left-right",
      [CONFIG.MINIMAL_STYLE_PREF]: false,
      [CONFIG.RULES_PREF]: JSON.stringify([
        { name: "Dev", color: "blue", color2: "cyan", domains: ["github.com"] },
      ]),
    });
    const prevFetch = globalThis.fetch;
    const encoder = new TextEncoder();
    globalThis.fetch = async (url) => {
      if (String(url).includes("/api/tags")) {
        return { ok: true, json: async () => ({ models: [{ name: "test-model" }] }) };
      }
      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(`${JSON.stringify({ response: JSON.stringify({ "0": "Dev", "1": "Cooking" }), done: true })}\n`),
            );
            controller.close();
          },
        }),
      };
    };

    t.after(() => {
      resetActiveRunForTests();
      globalThis.fetch = prevFetch;
      restoreServices();
      restoreEnv();
    });

    env.addTab("ws-a", { url: "https://gitlab.com/org/repo", title: "GitLab Repo" });
    env.addTab("ws-a", { url: "https://recipes.test/pasta", title: "Pasta" });

    let modalDialog = null;
    const origCreate = env.document.createElementNS.bind(env.document);
    env.document.createElementNS = (ns, tag) => {
      const el = origCreate(ns, tag);
      el.focus = () => {};
      if (tag === "dialog") {
        el.showModal = () => {
          el.open = true;
          modalDialog = el;
        };
        el.close = () => {
          el.open = false;
        };
      }
      return el;
    };

    const runPromise = handleOrganizeClick({ now: () => 5000 });
    while (!modalDialog) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const footerMeta = modalDialog.querySelector(".pm-footer-meta").textContent;
    assert.notEqual(footerMeta, "No rules changed");
    assert.equal(footerMeta, "Saves 1 rule, 1 domain");

    const devToggle = modalDialog.querySelector('[data-pm-toggle-group="Dev"]');
    assert.ok(devToggle, "Dev existing-group row rendered");
    const badge = devToggle.querySelector(".pm-rule-badge-mini");
    assert.ok(badge, "Dev mini rule badge rendered");
    assert.equal(
      badge.style.getPropertyValue("background"),
      buildGradientCss([bgForName("blue"), bgForName("cyan")], "left-right"),
    );

    click(findBtnByText(modalDialog, "Cancel"));
    await runPromise;
  });
});
