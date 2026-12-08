// Zen Tab Wand — tab-group manipulation: find/create/dissolve/consolidate,
// color application (named via Zen API; hex via CSS variable overrides), and the
// sort-ungrouped-to-top pass.

import {
  CONFIG,
  FOLDER_GROUP_SELECTOR,
  GRADIENT_STYLES,
  LOG,
  bgForName,
  closestFolderGroup,
  isUnsetLabel,
  isZenColorName,
  isValidHex,
} from "./config.mjs";
import { findCustomIcon, readCustomIconsPref } from "./custom-icons.mjs";
import { getGradientStyle, getMatchMode, isMinimalStyle } from "./rules.mjs";
import { getHostname, getTabTitle, getTabUrl } from "./tabs.mjs";
import { partitionGroupsForRules, sortTabsForRule } from "./ordering.mjs";

const escapeAttrValue = (value) =>
  String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');

const isMovableGroupTab = (el, workspaceId) =>
  Boolean(
    el?.isConnected &&
    el.tagName?.toLowerCase() === "tab" &&
    el.getAttribute("zen-workspace-id") === workspaceId &&
    !el.pinned &&
    !el.hasAttribute("zen-empty-tab") &&
    !el.hasAttribute("zen-glance-tab") &&
    !el.hasAttribute("zen-essential")
  );

// Top-level ungrouped split view in Zen (<tab-group split-view-group="true">)
// or Firefox (<tab-split-view-wrapper>): visually an ungrouped tab pair, not a
// named group folder, so it stays at the top alongside ungrouped <tab>s.
const isUngroupedSplitView = (el, workspaceId, escapedWs) => {
  if (!el?.isConnected || el.pinned) return false;
  const tag = el.tagName?.toLowerCase();
  if (tag !== "tab-split-view-wrapper" && !(tag === "tab-group" && el.hasAttribute("split-view-group"))) {
    return false;
  }
  return Array.from(el.querySelectorAll(`tab[zen-workspace-id="${escapedWs}"]`)).some((t) =>
    isMovableGroupTab(t, workspaceId)
  );
};

// Find an existing tab-group with the given label in the given workspace.
// Tries direct attribute match first (which doesn't always work because Zen doesn't
// reliably set zen-workspace-id on the tab-group itself), then falls back to label-only
// + verifying a child tab is in the workspace.
export const findExistingGroup = (name, workspaceId) => {
  if (!name || !workspaceId) return null;
  const escapedName = escapeAttrValue(name);
  const escapedWs = escapeAttrValue(workspaceId);
  try {
    const direct = document.querySelector(
      `${FOLDER_GROUP_SELECTOR}[label="${escapedName}"][zen-workspace-id="${escapedWs}"]`
    );
    if (direct?.isConnected) return direct;

    const candidates = document.querySelectorAll(`${FOLDER_GROUP_SELECTOR}[label="${escapedName}"]`);
    for (const candidate of candidates) {
      if (!candidate.isConnected) continue;
      if (candidate.querySelector(`tab[zen-workspace-id="${escapedWs}"]`)) {
        return candidate;
      }
    }
    return null;
  } catch (e) {
    console.error(`${LOG} findExistingGroup error for "${name}":`, e);
    return null;
  }
};

// Zen toggles the `collapsed` attribute as an HTML boolean: present (with
// empty-string value) = collapsed, absent = expanded. The previous check
// of `=== "true"` never matched and silently no-op'd. We also use the
// property setter when available, because Firefox's MozTabbrowserTabGroup
// setter both flips the attribute AND clears `aria-hidden` on inner tabs —
// crucial for our collapse CSS rule which keys off aria-hidden.
//
// Returns true if the group WAS collapsed (caller can decide to re-collapse
// after its work is done so newly-added tabs join the collapse properly).
export const expandIfCollapsed = (groupEl) => {
  if (!groupEl?.isConnected) return false;
  if (!groupEl.hasAttribute("collapsed")) return false;
  let didFlip = false;
  try { groupEl.collapsed = false; didFlip = true; } catch {}
  if (!didFlip) {
    try { groupEl.removeAttribute("collapsed"); } catch {}
    // Property setter wasn't available; manually clear aria-hidden so the
    // newly-visible tabs don't stay invisibly hidden by our CSS rule.
    for (const tab of groupEl.querySelectorAll("tab[aria-hidden]")) {
      try { tab.removeAttribute("aria-hidden"); } catch {}
    }
  }
  const labelEl = groupEl.querySelector(".tab-group-label");
  if (labelEl) labelEl.setAttribute("aria-expanded", "true");
  return true;
};

// Inverse of expandIfCollapsed — set collapsed back on. Uses the property
// setter so Firefox properly re-applies aria-hidden to ALL current tabs
// (including any that were added while the group was expanded).
export const collapseGroup = (groupEl) => {
  if (!groupEl?.isConnected) return;
  let didFlip = false;
  try { groupEl.collapsed = true; didFlip = true; } catch {}
  if (!didFlip) {
    try { groupEl.setAttribute("collapsed", ""); } catch {}
    // Fallback aria-hidden if property setter wasn't available
    for (const tab of groupEl.querySelectorAll("tab")) {
      if (!tab.hasAttribute("selected")) {
        try { tab.setAttribute("aria-hidden", "true"); } catch {}
      }
    }
  }
};

// Apply a color to a Zen tab-group. Two paths:
//   - Named Zen color: use Zen's native `group.color = name` setter so light/dark
//     variants are picked up via --tab-group-color-{name}*.
//   - Hex: override the CSS custom properties directly, deriving lighter "invert"
//     and "pale" variants so the collapsed-state CSS keeps readable contrast.
export const applyGroupColor = (groupEl, color) => {
  if (!groupEl?.isConnected || !color) return;

  if (isZenColorName(color)) {
    try {
      groupEl.style.removeProperty("--tab-group-color");
      groupEl.style.removeProperty("--tab-group-color-invert");
      groupEl.style.removeProperty("--tab-group-color-pale");
      groupEl.style.removeProperty("--tab-group-line-color");
      groupEl.color = color;
      console.debug(`${LOG} colored "${groupEl.getAttribute("label")}" → ${color} (named)`);
    } catch (e) {
      console.error(`${LOG} group.color setter failed:`, e);
    }
    return;
  }

  if (isValidHex(color)) {
    try {
      const invert = `color-mix(in srgb, ${color} ${CONFIG.HEX_INVERT_MIX_PERCENT}%, white)`;
      const pale = `color-mix(in srgb, ${color} ${CONFIG.HEX_PALE_MIX_PERCENT}%, white)`;
      groupEl.style.setProperty("--tab-group-color", color, "important");
      groupEl.style.setProperty("--tab-group-color-invert", invert, "important");
      groupEl.style.setProperty("--tab-group-color-pale", pale, "important");
      groupEl.style.setProperty("--tab-group-line-color", color, "important");
      console.debug(`${LOG} colored "${groupEl.getAttribute("label")}" → ${color} (hex)`);
    } catch (e) {
      console.error(`${LOG} style.setProperty failed:`, e);
    }
  }
};

const cssColorFor = (color) => {
  if (isZenColorName(color)) return bgForName(color);
  if (isValidHex(color)) return color;
  return "";
};

const gradientFor = (color1, color2) =>
  GRADIENT_STYLES[getGradientStyle()](color1, color2);

const applyGroupIcon = (groupEl, icon, customIcons = readCustomIconsPref()) => {
  const value = typeof icon === "string" ? icon.trim() : "";
  if (!value) {
    groupEl.style.removeProperty("--zao-tab-group-icon");
    groupEl.style.removeProperty("--zao-tab-group-icon-url");
    groupEl.classList.remove("zao-has-icon");
    groupEl.classList.remove("zao-has-custom-icon");
    return;
  }

  const custom = findCustomIcon(value, customIcons);
  if (value.startsWith("custom:") && !custom) {
    groupEl.style.removeProperty("--zao-tab-group-icon");
    groupEl.style.removeProperty("--zao-tab-group-icon-url");
    groupEl.classList.remove("zao-has-icon");
    groupEl.classList.remove("zao-has-custom-icon");
    return;
  }

  groupEl.classList.add("zao-has-icon");
  if (custom) {
    groupEl.style.removeProperty("--zao-tab-group-icon");
    groupEl.style.setProperty("--zao-tab-group-icon-url", `url("${custom.dataUrl.replace(/"/g, '\\"')}")`);
    groupEl.classList.add("zao-has-custom-icon");
    return;
  }

  groupEl.style.setProperty("--zao-tab-group-icon", JSON.stringify(value));
  groupEl.style.removeProperty("--zao-tab-group-icon-url");
  groupEl.classList.remove("zao-has-custom-icon");
};

export const applyGroupAppearance = (groupEl, rule) => {
  if (!groupEl?.isConnected || !rule) return;
  const customIcons = readCustomIconsPref();
  const solidColor = rule.color || rule.color2;
  if (solidColor) applyGroupColor(groupEl, solidColor);
  else clearGroupColor(groupEl);

  try {
    const color1 = cssColorFor(rule.color);
    const color2 = cssColorFor(rule.color2);
    if (color1 && color2) {
      groupEl.style.setProperty("--zao-tab-group-gradient", gradientFor(color1, color2));
      groupEl.classList.add("zao-has-gradient");
    } else {
      groupEl.style.removeProperty("--zao-tab-group-gradient");
      groupEl.classList.remove("zao-has-gradient");
    }

    applyGroupIcon(groupEl, rule.icon, customIcons);
  } catch (e) {
    console.error(`${LOG} applyGroupAppearance failed:`, e);
  }
};

// Strip our custom color overrides (used when minimal style is on, or when a rule's
// color is cleared).
export const clearGroupColor = (groupEl) => {
  if (!groupEl?.isConnected) return;
  try {
    groupEl.style.removeProperty("--tab-group-color");
    groupEl.style.removeProperty("--tab-group-color-invert");
    groupEl.style.removeProperty("--tab-group-color-pale");
    groupEl.style.removeProperty("--tab-group-line-color");
    groupEl.style.removeProperty("--zao-tab-group-gradient");
    groupEl.classList.remove("zao-has-gradient");
    groupEl.style.removeProperty("--zao-tab-group-icon");
    groupEl.style.removeProperty("--zao-tab-group-icon-url");
    groupEl.classList.remove("zao-has-icon");
    groupEl.classList.remove("zao-has-custom-icon");
  } catch (e) {
    console.error(`${LOG} clearGroupColor failed:`, e);
  }
};

/**
 * Walk every rule-named tab-group and either apply its rule.color or toggle the
 * `.zao-minimal` class (when minimal style pref is on). Catches groups that
 * Pass 1 didn't touch because their tabs were already correctly placed.
 *
 * @param workspaceId — scope to one workspace, or pass null/falsy to walk every
 *                      tab-group across all workspaces (rules are global, so
 *                      pref toggles like minimal-style should sync everywhere).
 * @returns number — count of groups visited (NOT count of mutated; some visits are no-ops).
 */
export const syncAllGroupColors = (workspaceId, rules, root = document) => {
  const minimal = isMinimalStyle();
  const ruleByName = new Map(rules.map((r) => [r.name, r]));
  const customIcons = readCustomIconsPref();
  const ruleNames = new Set(rules.map((r) => r.name));

  let touched = 0;
  const selector = workspaceId
    ? `${FOLDER_GROUP_SELECTOR}:has(tab[zen-workspace-id="${escapeAttrValue(workspaceId)}"])`
    : FOLDER_GROUP_SELECTOR;
  const groups = root.querySelectorAll(selector);
  for (const groupEl of groups) {
    const label = groupEl.getAttribute("label");
    if (!label || !ruleNames.has(label)) continue;

    if (minimal) {
      groupEl.classList.add("zao-minimal");
      clearGroupColor(groupEl);
      applyGroupIcon(groupEl, ruleByName.get(label)?.icon, customIcons);
    } else {
      groupEl.classList.remove("zao-minimal");
      if (ruleByName.has(label)) applyGroupAppearance(groupEl, ruleByName.get(label));
      else clearGroupColor(groupEl);
    }
    touched++;
  }
  return touched;
};

// Eject specific tabs out of whatever group they're in and park them at the top
// of the workspace's tab list. Used for skip-domain matches before Pass 1, so
// those tabs become ungrouped and stay ungrouped for the rest of the pipeline.
// Returns the number of tabs moved.
export const moveTabsToTop = (tabs, workspaceId) => {
  if (!workspaceId || !tabs?.length) {
    console.log(`${LOG} moveTabsToTop: short-circuit — workspaceId=${workspaceId}, tabs=${tabs?.length}`);
    return 0;
  }
  const tabsContainer = window.gZenWorkspaces?.activeWorkspaceElement?.tabsContainer;
  if (!tabsContainer) {
    console.log(`${LOG} moveTabsToTop: tabsContainer not found on activeWorkspaceElement`);
    return 0;
  }
  // gBrowser.ungroupTab is Firefox's "remove tab from group" API. Without it,
  // raw `tabsContainer.insertBefore` leaves Zen's tab-group bookkeeping
  // intact and Zen re-attaches the tab asynchronously. Call it before the
  // DOM move so both layers stay in sync.
  const ungroupApi = typeof gBrowser?.ungroupTab === "function" ? gBrowser.ungroupTab.bind(gBrowser) : null;
  const topAnchor = tabsContainer.firstChild;
  let moved = 0;
  for (const tab of tabs) {
    if (!tab?.isConnected) continue;
    try {
      if (ungroupApi && closestFolderGroup(tab)) {
        try { ungroupApi(tab); } catch (e) {
          console.warn(`${LOG} moveTabsToTop: ungroupTab failed for tab, continuing with DOM move:`, e);
        }
      }
      if (topAnchor && topAnchor.isConnected) {
        tabsContainer.insertBefore(tab, topAnchor);
      } else {
        tabsContainer.insertBefore(tab, tabsContainer.firstChild);
      }
      moved++;
    } catch (e) {
      console.error(`${LOG} moveTabsToTop: failed:`, e);
    }
  }
  return moved;
};

// After Pass 1, push any remaining ungrouped tab in the workspace to the top of the
// workspace's tab list (preserving relative DOM order).
export const moveUngroupedToTop = (workspaceId) => {
  if (!workspaceId) return 0;
  const tabsContainer = window.gZenWorkspaces?.activeWorkspaceElement?.tabsContainer;
  if (!tabsContainer) return 0;

  const escapedWs = escapeAttrValue(workspaceId);
  const ungrouped = [];
  for (const child of tabsContainer.children) {
    if (isMovableGroupTab(child, workspaceId) || isUngroupedSplitView(child, workspaceId, escapedWs)) {
      ungrouped.push(child);
    }
  }
  if (ungrouped.length === 0) return 0;

  // Keep Zen's leading zen-empty-tab sentinel at index 0 and skip items that
  // are already in position so no-op clicks report 0 moves.
  let cursor = tabsContainer.firstChild?.hasAttribute?.("zen-empty-tab")
    ? tabsContainer.firstChild
    : null;
  let moved = 0;
  for (const tab of ungrouped) {
    try {
      const target = cursor === null ? tabsContainer.firstChild : cursor.nextSibling;
      if (tab !== target) {
        if (target) tabsContainer.insertBefore(tab, target);
        else tabsContainer.appendChild(tab);
        moved++;
      }
      cursor = tab;
    } catch (e) {
      console.error(`${LOG} error moving ungrouped tab to top:`, e);
    }
  }
  return moved;
};

/**
 * Move every tab out of any tab-group whose label isn't in the current rule set
 * to the top of the workspace's tab list, then remove the now-empty group.
 * Runs BEFORE Pass 1 so Pass 1 sees clean state and can regroup the freed tabs.
 *
 * @returns {{ dissolved, ungrouped }} where:
 *   dissolved — number of stale groups whose <tab-group> element was removed
 *   ungrouped — number of tabs that were moved out of stale groups (NOT a count of
 *               previously-ungrouped tabs in the workspace)
 */
export const dissolveStaleGroups = (workspaceId, rules) => {
  if (!workspaceId) return { dissolved: 0, ungrouped: 0 };

  const ruleNames = new Set(rules.map((r) => r.name));
  const tabsContainer = window.gZenWorkspaces?.activeWorkspaceElement?.tabsContainer;
  if (!tabsContainer) {
    console.warn(`${LOG} dissolveStaleGroups: workspace tabsContainer not found`);
    return { dissolved: 0, ungrouped: 0 };
  }

  const escapedWs = escapeAttrValue(workspaceId);
  const groups = document.querySelectorAll(
    `${FOLDER_GROUP_SELECTOR}:has(tab[zen-workspace-id="${escapedWs}"])`
  );

  let dissolved = 0;
  let ungrouped = 0;
  // Snapshot of the workspace's first child BEFORE we start moving tabs in.
  // Inserting before this same anchor on every iteration places the freed tabs
  // at the top of the list in the order we discovered them.
  const topAnchor = tabsContainer.firstChild;

  for (const groupEl of groups) {
    if (!groupEl.isConnected) continue;
    const label = groupEl.getAttribute("label");
    if (isUnsetLabel(label) || ruleNames.has(label)) continue;

    const tabsInGroup = Array.from(
      groupEl.querySelectorAll(`tab[zen-workspace-id="${escapedWs}"]`)
    );

    // Tell Zen the tabs are leaving their group via the real API before
    // DOM-reparenting, so Zen's tab-group bookkeeping stays in sync.
    const ungroupApi = typeof gBrowser?.ungroupTab === "function" ? gBrowser.ungroupTab.bind(gBrowser) : null;
    for (const tab of tabsInGroup) {
      if (!tab.isConnected) continue;
      try {
        if (ungroupApi) {
          try { ungroupApi(tab); } catch (e) {
            console.warn(`${LOG} dissolveStaleGroups: ungroupTab failed, continuing with DOM move:`, e);
          }
        }
        if (topAnchor && topAnchor.isConnected) {
          tabsContainer.insertBefore(tab, topAnchor);
        } else {
          tabsContainer.insertBefore(tab, tabsContainer.firstChild);
        }
        ungrouped++;
      } catch (e) {
        console.error(`${LOG} error ungrouping tab from stale group "${label}":`, e);
      }
    }

    if (groupEl.isConnected && !groupEl.querySelector("tab")) {
      try {
        groupEl.remove();
        dissolved++;
        console.log(`${LOG} dissolved stale group "${label}" (${tabsInGroup.length} tab(s) → top of list)`);
      } catch (e) {
        console.error(`${LOG} error removing stale group "${label}":`, e);
      }
    }
  }

  return { dissolved, ungrouped };
};

/**
 * Remove any tab-group element with zero tabs. Useful after operations that
 * yank tabs out of their groups (Phase 4c "Fresh Rebuild" Arc-Tidy mode
 * is the main caller) — Zen sometimes auto-collapses empties but not always,
 * so this is a defensive cleanup.
 *
 * NOTE: this walks ALL tab-groups in the DOM, not just one workspace — empty
 * groups in other workspaces are equally invalid. workspaceId parameter is
 * accepted only for log consistency with the other dissolve helpers.
 *
 * @returns number — count of group elements removed.
 */
/**
 * Find a DOM-safe `insertBefore` anchor for gBrowser.addTabGroup.
 *
 * Bug context: passing any element that's INSIDE a <tab-group> as
 * `insertBefore` causes Zen to nest the new group inside the existing one
 * (the "subgroups" bug). Even passing the tab-group ELEMENT itself does this
 * — Zen treats `insertBefore: aTabGroup` as "create me INSIDE that group."
 *
 * Workaround: always anchor at the workspace's tabsContainer.firstChild,
 * which is guaranteed to be at workspace top-level (sibling of all groups,
 * not inside any). New groups thus appear at the top of the workspace —
 * an acceptable tradeoff vs the alternative of broken nested groups.
 *
 * The `tab` parameter is ignored in the current implementation but retained
 * for API compatibility with callers that pass `tabs[0]` for documentation.
 *
 * @returns {Element|null}
 */
export const findSafeInsertAnchor = () => {
  const tabsContainer = window.gZenWorkspaces?.activeWorkspaceElement?.tabsContainer;
  return tabsContainer?.firstChild || null;
};

export const dissolveEmptyGroups = () => {
  let removed = 0;
  for (const groupEl of document.querySelectorAll("tab-group")) {
    if (!groupEl.isConnected) continue;
    if (groupEl.querySelector("tab")) continue;
    const label = groupEl.getAttribute("label") || "(unnamed)";
    try {
      groupEl.remove();
      removed++;
      console.log(`${LOG} dissolved empty group "${label}"`);
    } catch (e) {
      console.error(`${LOG} error removing empty group "${label}":`, e);
    }
  }
  return removed;
};

/**
 * Merge tab-groups in the current workspace that share a label.
 * First DOM-order occurrence is the "canonical" winner; tabs from later duplicates
 * move into it, then the empty duplicate is removed.
 *
 * @returns {{ mergedLabels, tabsMoved }} where:
 *   mergedLabels — number of labels that had duplicates (count of dedupe operations)
 *   tabsMoved    — total tabs migrated from duplicates into their canonical group
 */
export const consolidateDuplicateGroups = (workspaceId) => {
  if (!workspaceId) return { mergedLabels: 0, tabsMoved: 0 };

  const escapedWs = escapeAttrValue(workspaceId);
  const groups = document.querySelectorAll(
    `${FOLDER_GROUP_SELECTOR}:has(tab[zen-workspace-id="${escapedWs}"])`
  );

  const byLabel = new Map();
  for (const groupEl of groups) {
    if (!groupEl.isConnected) continue;
    const label = groupEl.getAttribute("label");
    if (isUnsetLabel(label)) continue;
    if (!byLabel.has(label)) byLabel.set(label, []);
    byLabel.get(label).push(groupEl);
  }

  let mergedLabels = 0;
  let totalTabsMoved = 0;

  for (const [label, groupEls] of byLabel) {
    if (groupEls.length < 2) continue;

    const canonical = groupEls[0];
    expandIfCollapsed(canonical);
    let movedThisLabel = 0;

    for (let i = 1; i < groupEls.length; i++) {
      const dup = groupEls[i];
      if (!dup.isConnected) continue;

      const dupTabs = Array.from(
        dup.querySelectorAll(`tab[zen-workspace-id="${escapedWs}"]`)
      );
      for (const tab of dupTabs) {
        if (!tab.isConnected) continue;
        try {
          gBrowser.moveTabToExistingGroup(tab, canonical);
          movedThisLabel++;
        } catch (e) {
          console.error(`${LOG} error merging tab into "${label}":`, e);
        }
      }

      if (dup.isConnected && !dup.querySelector("tab")) {
        try { dup.remove(); } catch (e) {
          console.error(`${LOG} error removing empty duplicate "${label}":`, e);
        }
      }
    }

    mergedLabels++;
    totalTabsMoved += movedThisLabel;
    console.log(`${LOG} consolidated ${groupEls.length} "${label}" groups → 1 (moved ${movedThisLabel} tab(s))`);
  }

  return { mergedLabels, tabsMoved: totalTabsMoved };
};

// Wrap DOM moves in Firefox/Zen's handleTabMove when available so SessionStore
// and ZenWindowSync see TabMove/TabGroupMoved even when no tab changed groups.
// Guard against empty <tab-group> / <tab-split-view-wrapper> containers because
// Tabbrowser.#handleTabMove reads previousTabStates[0].tabIndex unconditionally.
const performTabTreeMove = (element, domMoveFn) => {
  const browser = globalThis.gBrowser;
  const moveApi =
    typeof browser?.handleTabMove === "function"
      ? browser.handleTabMove.bind(browser)
      : typeof browser?.zenHandleTabMove === "function"
        ? browser.zenHandleTabMove.bind(browser)
        : null;
  const tag = element?.tagName?.toLowerCase();
  const isContainer = tag === "tab-group" || tag === "tab-split-view-wrapper";
  const hasTabs = !isContainer || (element.tabs ? element.tabs.length > 0 : Boolean(element.querySelector?.("tab")));
  if (moveApi && hasTabs) {
    moveApi(element, domMoveFn);
  } else {
    domMoveFn();
  }
};

const isWorkspaceFolderGroup = (el, escapedWs) =>
  Boolean(
    el?.isConnected &&
    el.tagName?.toLowerCase() === "tab-group" &&
    !el.pinned &&
    !el.hasAttribute("split-view-group") &&
    el.querySelector(`tab[zen-workspace-id="${escapedWs}"]`)
  );

// Walk `orderedEls` right-to-left, placing each out-of-place element directly
// before `nextAnchor` (starting at `endAnchor`). Only advances `nextAnchor` if
// the element actually ends up in position, so a thrown move never drags earlier
// siblings to the wrong part of `parent`.
const reorderChildrenBeforeAnchor = (parent, orderedEls, endAnchor, move, describeError) => {
  let moved = 0;
  let nextAnchor = endAnchor;
  for (let i = orderedEls.length - 1; i >= 0; i--) {
    const el = orderedEls[i];
    const alreadyInPlace = nextAnchor
      ? el.nextElementSibling === nextAnchor
      : el === parent.lastElementChild;
    if (alreadyInPlace) {
      nextAnchor = el;
      continue;
    }
    try {
      move(el, () => parent.insertBefore(el, nextAnchor));
      moved++;
      nextAnchor = el;
    } catch (e) {
      console.error(`${LOG} ${describeError(el)}:`, e);
      // If a post-move listener threw after insertBefore already relocated `el`,
      // keep nextAnchor accurate for earlier iterations.
      if (nextAnchor ? el.nextElementSibling === nextAnchor : el === parent.lastElementChild) {
        nextAnchor = el;
      }
    }
  }
  return moved;
};

/**
 * Reorder rule-matched `<tab-group>` folders in the active workspace's
 * `tabsContainer` to match `rules[]` row order, directly beneath top ungrouped
 * tabs (and ungrouped split views) and ahead of non-rule groups and
 * `#tabbrowser-arrowscrollbox-periphery`.
 *
 * @returns {number} count of `<tab-group>` DOM moves performed.
 */
export const sortRuleGroupsInSidebar = (workspaceId, rules, opts = {}) => {
  const tabsContainer =
    opts.tabsContainer ?? globalThis.window?.gZenWorkspaces?.activeWorkspaceElement?.tabsContainer;
  if (!workspaceId || !tabsContainer || !Array.isArray(rules) || rules.length === 0) return 0;

  const move = opts.moveNode ?? performTabTreeMove;
  const escapedWs = escapeAttrValue(workspaceId);
  const children = Array.from(tabsContainer.children);
  const workspaceGroups = children.filter((el) => isWorkspaceFolderGroup(el, escapedWs));
  if (workspaceGroups.length === 0) return 0;

  const { orderedRuleGroups } = partitionGroupsForRules(workspaceGroups, rules, {
    getLabel: (el) => el.getAttribute("label") || "",
  });
  if (orderedRuleGroups.length === 0) return 0;

  // Find the first non-rule-group sibling AFTER the last top-level ungrouped
  // tab / zen-empty-tab / ungrouped split view so we never place folders above
  // ungrouped tabs (even when called standalone) or below "+ New Tab" periphery.
  const isTopUngroupedItem = (el) =>
    el.tagName?.toLowerCase() === "tab" || isUngroupedSplitView(el, workspaceId, escapedWs);
  let lastTopIdx = -1;
  for (let i = 0; i < children.length; i++) {
    if (isTopUngroupedItem(children[i])) lastTopIdx = i;
  }
  const ruleGroupSet = new Set(orderedRuleGroups);
  let insertAnchor = null;
  for (let i = lastTopIdx + 1; i < children.length; i++) {
    if (!ruleGroupSet.has(children[i])) {
      insertAnchor = children[i];
      break;
    }
  }

  return reorderChildrenBeforeAnchor(
    tabsContainer,
    orderedRuleGroups,
    insertAnchor,
    move,
    (el) => `sortRuleGroupsInSidebar: failed moving "${el.getAttribute("label")}"`
  );
};

const collectMovableGroupItems = (container, workspaceId, escapedWs) => {
  const items = [];
  for (const el of Array.from(container.children)) {
    if (!el?.isConnected) continue;
    const tag = el.tagName?.toLowerCase();
    if (tag === "tab") {
      if (!isMovableGroupTab(el, workspaceId)) continue;
      items.push({
        el,
        tabInfos: [{ hostname: getHostname(getTabUrl(el)), title: getTabTitle(el) }],
      });
    } else if (
      tag === "tab-split-view-wrapper" ||
      (tag === "tab-group" && el.hasAttribute("split-view-group"))
    ) {
      const innerTabs = Array.from(
        el.querySelectorAll(`tab[zen-workspace-id="${escapedWs}"]`)
      ).filter((t) => isMovableGroupTab(t, workspaceId));
      if (innerTabs.length === 0) continue;
      items.push({
        el,
        tabInfos: innerTabs.map((t) => ({ hostname: getHostname(getTabUrl(t)), title: getTabTitle(t) })),
      });
    }
  }
  return items;
};

/**
 * Reorder tabs inside every rule-matched `<tab-group>` in the active workspace
 * to follow that rule's pill order (`getOrderedMatches`), preserving ties and
 * parking unmatched tabs at the bottom of the group.
 *
 * Iterates direct children of `.tab-group-container` (matching Zen's
 * MozTabbrowserTabGroup.tabs) so `.zen-tab-group-start`, label/overflow chrome,
 * and nested `<tab zen-glance-tab="true">` elements inside `.tab-content` stay
 * untouched.
 *
 * @returns {{ groupsSorted: number, tabsMoved: number }}
 */
export const sortTabsInRuleGroups = (workspaceId, rules, opts = {}) => {
  const tabsContainer =
    opts.tabsContainer ?? globalThis.window?.gZenWorkspaces?.activeWorkspaceElement?.tabsContainer;
  if (!workspaceId || !tabsContainer || !Array.isArray(rules) || rules.length === 0) {
    return { groupsSorted: 0, tabsMoved: 0 };
  }

  const matchMode = opts.matchMode ?? getMatchMode();
  const move = opts.moveNode ?? performTabTreeMove;
  const escapedWs = escapeAttrValue(workspaceId);

  const rulesByName = new Map();
  for (const rule of rules) {
    if (!rule?.name) continue;
    if (!rulesByName.has(rule.name)) rulesByName.set(rule.name, []);
    rulesByName.get(rule.name).push(rule);
  }

  let groupsSorted = 0;
  let tabsMoved = 0;

  for (const groupEl of Array.from(tabsContainer.children)) {
    if (!isWorkspaceFolderGroup(groupEl, escapedWs)) continue;
    const label = groupEl.getAttribute("label") || "";
    const matchingRules = rulesByName.get(label);
    if (!matchingRules) continue;

    const container =
      groupEl.groupContainer ||
      groupEl.querySelector?.(":scope > .tab-group-container") ||
      groupEl;
    const movable = collectMovableGroupItems(container, workspaceId, escapedWs);
    if (movable.length < 2) continue;

    const sorted = sortTabsForRule(movable, matchingRules, {
      matchMode,
      getTabInfo: (entry) => entry.tabInfos,
    });
    if (movable.every((entry, idx) => entry === sorted[idx])) continue;

    // Anchor after the movable run (null in Zen's .tab-group-container, or
    // .tab-group-overflow-count-container in flat fallback markup) so leading
    // .zen-tab-group-start and label/overflow chrome never move.
    const containerChildren = Array.from(container.children);
    const movableElSet = new Set(movable.map((m) => m.el));
    const firstMovableIdx = containerChildren.findIndex((el) => movableElSet.has(el));
    let endAnchor = null;
    for (let i = firstMovableIdx + 1; i < containerChildren.length; i++) {
      if (!movableElSet.has(containerChildren[i])) {
        endAnchor = containerChildren[i];
        break;
      }
    }

    // Reorder directly inside the container without expanding collapsed groups:
    // every item is already a member of this group, and Zen's #observeTabChanges
    // updates aria-posinset/aria-hidden automatically. Expanding+re-collapsing
    // here would cause a 1-frame flash and transiently clear COLLAPSED_GROUPS_PREF.
    const movedInGroup = reorderChildrenBeforeAnchor(
      container,
      sorted.map((entry) => entry.el),
      endAnchor,
      move,
      () => `sortTabsInRuleGroups: failed moving tab in "${label}"`
    );

    if (movedInGroup > 0) {
      groupsSorted++;
      tabsMoved += movedInGroup;
    }
  }

  return { groupsSorted, tabsMoved };
};

export const applyRuleOrdering = (workspaceId, rules, opts = {}) => {
  const groupsMoved = sortRuleGroupsInSidebar(workspaceId, rules, opts);
  const { groupsSorted, tabsMoved } = sortTabsInRuleGroups(workspaceId, rules, opts);
  return { groupsMoved, groupsSorted, tabsMoved };
};
