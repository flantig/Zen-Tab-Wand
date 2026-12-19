// Zen Tab Wand — tab enumeration + DOM helpers.

import { closestFolderGroup, isUnsetLabel } from "./config.mjs";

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
export const getTabUrl = (tab) => {
  const browser =
    tab.linkedBrowser ||
    tab._linkedBrowser ||
    gBrowser?.getBrowserForTab?.(tab);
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

/**
 * Snapshot eligible tabs in the active workspace.
 *
 * @returns { workspaceId, tabs } where each tab is:
 *   {
 *     id: number,           // positional index within this snapshot — NOT a stable tab id
 *     title: string,
 *     url: string,
 *     hostname: string,     // www.-stripped; "" for about:* URLs
 *     currentGroup: string | null,  // label of the tab-group it's currently in, or null
 *     _tab: <tab>           // live DOM element. underscore convention: "internal/not-serializable"
 *                           //   — callers may mutate via gBrowser.* APIs but should never
 *                           //     JSON.stringify a tab info object directly.
 *   }
 *
 * Grouped tabs ARE included — Pass 1 may want to move them between groups when their
 * current placement disagrees with the rules. Filters out: pinned, empty (placeholder),
 * glance, essential, and tabs from other workspaces.
 */
export const getEligibleTabs = () => {
  const workspaceId = window.gZenWorkspaces?.activeWorkspace;
  if (!workspaceId || typeof gBrowser === "undefined" || !gBrowser.tabs) {
    return { workspaceId: null, tabs: [] };
  }

  const tabs = Array.from(gBrowser.tabs)
    .filter((tab) => {
      if (!tab?.isConnected) return false;
      if (tab.getAttribute("zen-workspace-id") !== workspaceId) return false;
      if (tab.pinned) return false;
      if (tab.hasAttribute("zen-empty-tab")) return false;
      if (tab.hasAttribute("zen-glance-tab")) return false;
      if (tab.hasAttribute("zen-essential")) return false;
      return true;
    })
    .map((tab, idx) => {
      const url = getTabUrl(tab);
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
