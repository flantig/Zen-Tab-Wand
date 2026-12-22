// Zen Tab Wand — tab enumeration + DOM helpers.

import { closestFolderGroup, isUnsetLabel } from "./config.mjs";
import { matchesDomain } from "./ordering.mjs";

export const getTabTitle = (tab) => {
  if (!tab?.isConnected) return "";
  const labelAttr = tab.getAttribute("label");
  if (labelAttr && labelAttr.trim()) return labelAttr.trim();
  const labelEl = tab.querySelector(".tab-label, .tab-text");
  return (labelEl?.textContent || "").trim();
};

// Resolve a tab's URL through whatever linked-browser handle is currently populated.
// Each fallback covers a different lifecycle moment:
//   tab.linkedBrowser      — normal steady-state (set after the browser binding loads)
//   tab._linkedBrowser     — Zen's pre-binding cache during early init
//   gBrowser.getBrowserForTab — API-style lookup; covers exotic tab types
export const getTabUrl = (tab, browserController = globalThis.gBrowser) => {
  const browser =
    tab.linkedBrowser ||
    tab._linkedBrowser ||
    browserController?.getBrowserForTab?.(tab);
  return browser?.currentURI?.spec || "";
};

export const getHostname = (url) => {
  if (!url || url.startsWith("about:")) return "";
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
};

export const WORKSPACE_ID_ATTR = "zen-workspace-id";
export const TAB_GROUP_TAG = "tab-group";
export const ARIA_HIDDEN_ATTR = "aria-hidden";
export const EMPTY_TAB_ATTR = "zen-empty-tab";
export const COLLAPSED_ATTR = "collapsed"; // dupe:allow Zen/XUL boolean attribute name
export const SPLIT_VIEW_SELECTOR = "tab-split-view-wrapper, tab-group[split-view-group]";

/**
 * Return true when `el` is inside a Zen or Firefox split-view container.
 * Uses `closest()` so both standalone and nested split views are detected
 * without matching regular folder `<tab-group>` elements.
 */
export const isInsideSplitView = (el) =>
  Boolean(el?.closest?.(SPLIT_VIEW_SELECTOR));

/**
 * Return true when `el` is a connected, non-closing, non-pinned, non-essential,
 * non-empty, non-glance `<tab>` in `workspaceId`. Excludes split-view tabs by
 * default; callers that move split containers as a unit pass `allowSplitView`.
 */
export const isEligibleTabElement = (
  el,
  workspaceId,
  { allowSplitView = false } = {},
) =>
  Boolean(
    el?.isConnected &&
      workspaceId &&
      el.tagName?.toLowerCase() === "tab" &&
      !el.closing &&
      el.getAttribute?.(WORKSPACE_ID_ATTR) === workspaceId &&
      !el.pinned &&
      !el.hasAttribute?.(EMPTY_TAB_ATTR) &&
      !el.hasAttribute?.("zen-glance-tab") &&
      !el.hasAttribute?.("zen-essential") &&
      (allowSplitView || !isInsideSplitView(el)),
  );

/**
 * Re-validate a snapshotted tab element right before mutating it or saving its
 * hostname to rules. Checks live connectivity, workspace ownership, pin/essential
 * flags, split-view exclusion, and that its current hostname/URL still matches
 * `expectedUrl` when provided.
 */
export const isTabStillEligible = (tab, workspaceId, expectedUrl) => {
  if (!isEligibleTabElement(tab, workspaceId)) return false;
  if (expectedUrl === undefined || expectedUrl === null) return true;
  const currentUrl = getTabUrl(tab);
  const expectedHost = getHostname(expectedUrl);
  if (expectedHost) return getHostname(currentUrl) === expectedHost;
  return currentUrl === expectedUrl;
};

/**
 * Snapshot eligible tabs in the specified workspace (defaulting to the active
 * workspace only when `workspaceId` is omitted).
 *
 * @returns { workspaceId, tabs } where each tab is:
 *   {
 *     id: number,           // positional index within this snapshot - NOT a stable tab id
 *     title: string,
 *     url: string,
 *     hostname: string,     // www.-stripped; "" for about:* URLs
 *     currentGroup: string | null,  // label of the tab-group it's currently in, or null
 *     _tab: <tab>           // live DOM element. underscore convention: "internal/not-serializable"
 *                           //   - callers may mutate via gBrowser.* APIs but should never
 *                           //     JSON.stringify a tab info object directly.
 *   }
 *
 * Grouped tabs ARE included - Pass 1 may want to move them between groups when their
 * current placement disagrees with the rules. Filters out: pinned, closing, empty
 * (placeholder), glance, essential, split-view tabs, and tabs from other workspaces.
 */
export const getEligibleTabs = (
  workspaceId = globalThis.window?.gZenWorkspaces?.activeWorkspace,
  browserController = globalThis.gBrowser,
) => {
  if (!workspaceId || !browserController?.tabs) {
    return { workspaceId: null, tabs: [] };
  }

  const tabs = Array.from(browserController.tabs)
    .filter((tab) => isEligibleTabElement(tab, workspaceId))
    .map((tab, idx) => {
      const url = getTabUrl(tab, browserController);
      const currentGroupEl = closestFolderGroup(tab);
      const rawLabel = currentGroupEl?.getAttribute("label") || "";
      return {
        id: idx,
        title: getTabTitle(tab) || "(untitled)",
        url,
        hostname: getHostname(url),
        currentGroup: isUnsetLabel(rawLabel) ? null : rawLabel,
        _tab: tab,
      };
    });

  return { workspaceId, tabs };
};

/** Test the skip-domain patterns against a tab snapshot, including wildcard rules. */
export const isSkippedDomainTab = (tabInfo, patterns) =>
  patterns.some((pattern) => matchesDomain(tabInfo.hostname, pattern));

// Cached DOM lookups for the toolbar button injection points.
// Invalidate on workspace changes (the active workspace's separator changes).
export const domCache = {
  separators: null,
  commandSet: null,

  getSeparators() {
    if (!this.separators || !this.separators.length) {
      this.separators = document.querySelectorAll(".pinned-tabs-container-separator");
    }
    return this.separators;
  },

  getCommandSet() {
    if (!this.commandSet) {
      this.commandSet = document.querySelector("commandset#zenCommandSet");
    }
    return this.commandSet;
  },

  invalidate() {
    this.separators = null;
    this.commandSet = null;
  },
};
