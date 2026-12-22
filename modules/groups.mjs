// Zen Tab Wand — tab-group manipulation: find/create/dissolve/consolidate,
// color application (named via Zen API; hex via CSS variable overrides), and the
// sort-ungrouped-to-top pass.

import {
  CONFIG,
  FOLDER_GROUP_SELECTOR,
  LOG,
  buildGradientCss,
  closestFolderGroup,
  getRuleStops,
  isUnsetLabel,
  isZenColorName,
  isValidHex,
  resolveStopColor,
} from "./config.mjs";
import { findCustomIcon, readCustomIconsPref } from "./custom-icons.mjs";
import {
  getGradientStyle,
  getMatchMode,
  isMinimalStyle,
  readCollapsedGroupsPref,
  writeCollapsedGroupsPref,
} from "./rules.mjs";
import {
  ARIA_HIDDEN_ATTR,
  COLLAPSED_ATTR,
  EMPTY_TAB_ATTR,
  SPLIT_VIEW_SELECTOR,
  TAB_GROUP_TAG,
  getHostname,
  getTabTitle,
  getTabUrl,
  isEligibleTabElement,
  isInsideSplitView,
} from "./tabs.mjs";
import { partitionGroupsForRules, sortTabsForRule } from "./ordering.mjs";

const escapeAttrValue = (value) =>
  String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');

const isMovableGroupTab = (el, workspaceId, opts) =>
  isEligibleTabElement(el, workspaceId, opts);

/**
 * Return true when `el` is a Zen or Firefox split-view wrapper container.
 * Distinguishes split-view `<tab-group split-view-group>` nodes from folder groups.
 */
export const isSplitViewContainer = (el) => {
  const tag = el?.tagName?.toLowerCase();
  return (
    tag === "tab-split-view-wrapper" ||
    (tag === TAB_GROUP_TAG && Boolean(el.hasAttribute?.("split-view-group")))
  );
};

const isFolderGroup = (el) =>
  el?.tagName?.toLowerCase() === TAB_GROUP_TAG &&
  !el.hasAttribute?.("split-view-group");

/**
 * Return the element holding a folder group's member tabs and nested split
 * views, preferring Zen's `.tab-group-container` wrapper over flat fallback markup.
 */
export const getGroupBodyContainer = (groupEl) =>
  groupEl.groupContainer ||
  groupEl.querySelector?.(":scope > .tab-group-container") ||
  groupEl;

const isGroupOrSplitContainer = (el) =>
  isFolderGroup(el) || isSplitViewContainer(el);

/**
 * Resolve the `<zen-workspace>` element for `workspaceId`.
 * Uses `gZenWorkspaces.workspaceElement(id)` with `document.getElementById(id)`
 * fallback when `workspaceId` is non-empty, and falls back to
 * `activeWorkspaceElement` only when `workspaceId` is omitted.
 */
export const getWorkspaceElement = (workspaceId) => {
  const ws = globalThis.window?.gZenWorkspaces;
  if (workspaceId) {
    try {
      const el = ws?.workspaceElement?.(workspaceId);
      if (el) return el;
    } catch {}
    const byId = globalThis.document?.getElementById?.(workspaceId);
    if (byId) return byId;
    return null;
  }
  return ws?.activeWorkspaceElement || null;
};

/**
 * Resolve the `tabsContainer` element for `workspaceId` via `getWorkspaceElement`.
 * Returns `null` when an explicit `workspaceId` cannot be resolved so callers
 * never mutate a different workspace's container by mistake.
 */
export const getWorkspaceTabsContainer = (workspaceId) =>
  getWorkspaceElement(workspaceId)?.tabsContainer || null;

/**
 * Return direct folder `<tab-group>` children of `workspaceId`'s `tabsContainer`.
 * Excludes split-view groups and avoids cross-workspace `:has()` queries.
 */
export const getWorkspaceFolderGroups = (workspaceId) => {
  const tabsContainer = getWorkspaceTabsContainer(workspaceId);
  if (!tabsContainer) return [];
  const groups = [];
  for (const child of Array.from(tabsContainer.children || [])) {
    if (child?.isConnected && isFolderGroup(child)) {
      groups.push(child);
    }
  }
  return groups;
};

/**
 * Collect movable items inside a folder `<tab-group>` belonging to `workspaceId`.
 * Nested split-view containers are returned once as whole units rather than as
 * individual inner tabs so dissolve/consolidate passes never break split views.
 */
export const collectGroupMoveUnits = (groupEl, workspaceId) => {
  if (!groupEl || !workspaceId) return [];
  const units = [];
  const seen = new Set();
  for (const tab of Array.from(groupEl.querySelectorAll?.("tab") || [])) {
    if (!isEligibleTabElement(tab, workspaceId, { allowSplitView: true })) continue;
    const splitEl = tab.closest?.(SPLIT_VIEW_SELECTOR);
    if (splitEl && splitEl !== groupEl && groupEl.contains?.(splitEl)) {
      if (!seen.has(splitEl)) {
        seen.add(splitEl);
        units.push(splitEl);
      }
      continue;
    }
    if (!seen.has(tab)) {
      seen.add(tab);
      units.push(tab);
    }
  }
  return units;
};

// Top-level ungrouped split view in Zen (<tab-group split-view-group="true">)
// or Firefox (<tab-split-view-wrapper>): visually an ungrouped tab pair, not a
// named group folder, so it stays at the top alongside ungrouped <tab>s.
const isUngroupedSplitView = (el, workspaceId, escapedWs) => {
  if (!el?.isConnected || el.pinned) return false;
  if (!isSplitViewContainer(el)) return false;
  return Array.from(el.querySelectorAll(`tab[zen-workspace-id="${escapedWs}"]`)).some((t) =>
    isMovableGroupTab(t, workspaceId, { allowSplitView: true })
  );
};

/**
 * Find an existing folder `<tab-group>` with `label === name` strictly inside
 * `workspaceId`'s `tabsContainer`. Avoids cross-workspace label collisions and
 * never matches split-view groups.
 */
export const findExistingGroup = (name, workspaceId) => {
  if (!name || !workspaceId) return null;
  try {
    for (const groupEl of getWorkspaceFolderGroups(workspaceId)) {
      if (groupEl.getAttribute("label") === name) {
        return groupEl;
      }
    }
    return null;
  } catch (e) {
    console.error(`${LOG} findExistingGroup error for "${name}":`, e);
    return null;
  }
};

export { findExistingGroup as findGroupByLabel };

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
  if (!groupEl.hasAttribute(COLLAPSED_ATTR)) return false;
  let didFlip = false;
  try { groupEl.collapsed = false; didFlip = true; } catch {}
  if (!didFlip) {
    try { groupEl.removeAttribute(COLLAPSED_ATTR); } catch {}
    // Property setter wasn't available; manually clear aria-hidden so the
    // newly-visible tabs don't stay invisibly hidden by our CSS rule.
    for (const tab of groupEl.querySelectorAll(`tab[${ARIA_HIDDEN_ATTR}]`)) {
      try { tab.removeAttribute(ARIA_HIDDEN_ATTR); } catch {}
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
    try { groupEl.setAttribute(COLLAPSED_ATTR, ""); } catch {}
    // Fallback aria-hidden if property setter wasn't available
    for (const tab of groupEl.querySelectorAll("tab")) {
      if (!tab.hasAttribute("selected")) {
        try { tab.setAttribute(ARIA_HIDDEN_ATTR, "true"); } catch {}
      }
    }
  }
};

/**
 * Native CSS custom properties written onto `<tab-group>` by Zen 1.27b's
 * `MozTabbrowserTabGroup.color` setter. Shared so clearing never relies on
 * `groupEl.color = ""` (which writes invalid `var(--tab-group-)` values).
 */
export const NATIVE_TAB_GROUP_COLOR_PROPS = Object.freeze([
  "--tab-group-color",
  "--tab-group-color-invert",
  "--tab-group-color-pale",
  "--tab-group-background-color",
  "--tab-group-text-color",
  "--tab-group-text-color-invert",
  "--tab-group-background-color-hover",
]);

/**
 * Custom CSS property and class names shared by appearance syncing and Undo
 * snapshotting so neither module drifts or repeats raw strings.
 */
export const GROUP_STYLE_PROPS = Object.freeze({
  color: "--tab-group-color",
  gradient: "--zao-tab-group-gradient",
  icon: "--zao-tab-group-icon",
  iconUrl: "--zao-tab-group-icon-url",
});

export const GROUP_STYLE_CLASSES = Object.freeze({
  hasGradient: "zao-has-gradient",
  hasIcon: "zao-has-icon",
  hasCustomIcon: "zao-has-custom-icon",
  minimal: "zao-minimal",
});

const removeNativeColorProps = (groupEl) => {
  for (const prop of NATIVE_TAB_GROUP_COLOR_PROPS) {
    groupEl.style.removeProperty(prop);
  }
  groupEl.style.removeProperty("--tab-group-line-color");
};

/**
 * Sync a folder group's current `collapsed` attribute into
 * `CONFIG.COLLAPSED_GROUPS_PREF` when the stored set disagrees.
 * Skips unnamed groups and avoids unnecessary pref writes on no-ops.
 */
export const persistGroupCollapsedState = (groupEl) => {
  const label = groupEl?.getAttribute?.("label");
  if (!label) return;
  const isCollapsed = Boolean(groupEl.hasAttribute?.(COLLAPSED_ATTR));
  const set = readCollapsedGroupsPref();
  const had = set.has(label);
  if (isCollapsed && !had) set.add(label);
  else if (!isCollapsed && had) set.delete(label);
  else return;
  writeCollapsedGroupsPref(set);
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
      removeNativeColorProps(groupEl);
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
      groupEl.style.setProperty("--tab-group-color", color, "important"); // dupe:allow CSS priority keyword
      groupEl.style.setProperty("--tab-group-color-invert", invert, "important");
      groupEl.style.setProperty("--tab-group-color-pale", pale, "important"); // dupe:allow CSS priority keyword
      groupEl.style.setProperty("--tab-group-line-color", color, "important");
      console.debug(`${LOG} colored "${groupEl.getAttribute("label")}" → ${color} (hex)`);
    } catch (e) {
      console.error(`${LOG} style.setProperty failed:`, e);
    }
  }
};

const cssColorFor = (color) => resolveStopColor(color);

const applyGroupIcon = (groupEl, icon, customIcons = readCustomIconsPref()) => {
  const value = typeof icon === "string" ? icon.trim() : "";
  if (!value) {
    groupEl.style.removeProperty(GROUP_STYLE_PROPS.icon);
    groupEl.style.removeProperty(GROUP_STYLE_PROPS.iconUrl);
    groupEl.classList.remove(GROUP_STYLE_CLASSES.hasIcon);
    groupEl.classList.remove(GROUP_STYLE_CLASSES.hasCustomIcon);
    return;
  }

  const custom = findCustomIcon(value, customIcons);
  if (value.startsWith("custom:") && !custom) {
    groupEl.style.removeProperty(GROUP_STYLE_PROPS.icon);
    groupEl.style.removeProperty(GROUP_STYLE_PROPS.iconUrl);
    groupEl.classList.remove(GROUP_STYLE_CLASSES.hasIcon);
    groupEl.classList.remove(GROUP_STYLE_CLASSES.hasCustomIcon);
    return;
  }

  groupEl.classList.add(GROUP_STYLE_CLASSES.hasIcon);
  if (custom) {
    groupEl.style.removeProperty(GROUP_STYLE_PROPS.icon);
    groupEl.style.setProperty(GROUP_STYLE_PROPS.iconUrl, `url("${custom.dataUrl.replace(/"/g, '\\"')}")`);
    groupEl.classList.add(GROUP_STYLE_CLASSES.hasCustomIcon);
    return;
  }

  groupEl.style.setProperty(GROUP_STYLE_PROPS.icon, JSON.stringify(value));
  groupEl.style.removeProperty(GROUP_STYLE_PROPS.iconUrl);
  groupEl.classList.remove(GROUP_STYLE_CLASSES.hasCustomIcon);
};

/**
 * Apply Look & Feel visual styling (minimal mode, rule solid/gradient color,
 * or fallback color plus emoji/custom icon) to a single folder `<tab-group>`.
 *
 * When `minimal` is enabled, adds `.zao-minimal` and strips all native/custom
 * colors and gradients while preserving any rule icon. When `minimal` is off
 * and `syncMinimalClass` is true, removes `.zao-minimal` and restores a
 * non-rule group's surviving native color (`fallbackColor` or `groupEl.color`).
 * Returns true if the group's visual styling was applied or updated.
 */
export const applyGroupAppearance = (
  groupEl,
  rule = null,
  {
    minimal = isMinimalStyle(),
    customIcons = readCustomIconsPref(),
    fallbackColor = "",
    syncMinimalClass = false,
  } = {},
) => {
  if (!groupEl?.isConnected) return false;

  if (minimal) {
    groupEl.classList.add(GROUP_STYLE_CLASSES.minimal);
    clearGroupColor(groupEl);
    applyGroupIcon(groupEl, rule?.icon, customIcons);
    return true;
  }

  const wasMinimal = groupEl.classList.contains(GROUP_STYLE_CLASSES.minimal);
  if (syncMinimalClass && wasMinimal) {
    groupEl.classList.remove(GROUP_STYLE_CLASSES.minimal);
  }

  if (rule) {
    const gradientStyle = getGradientStyle();
    const solidColor =
      gradientStyle === "none"
        ? rule.color
        : rule.color || rule.color2 || rule.color3;
    if (solidColor) applyGroupColor(groupEl, solidColor);
    else clearGroupColor(groupEl);

    try {
      const cssStops = getRuleStops(rule).map(cssColorFor).filter(Boolean);
      const gradientCss = buildGradientCss(cssStops, gradientStyle);
      if (gradientCss) {
        groupEl.style.setProperty(GROUP_STYLE_PROPS.gradient, gradientCss);
        groupEl.classList.add(GROUP_STYLE_CLASSES.hasGradient);
      } else {
        groupEl.style.removeProperty(GROUP_STYLE_PROPS.gradient);
        groupEl.classList.remove(GROUP_STYLE_CLASSES.hasGradient);
      }

      applyGroupIcon(groupEl, rule.icon, customIcons);
    } catch (e) {
      console.error(`${LOG} applyGroupAppearance failed:`, e);
    }
    return true;
  }

  if (fallbackColor) {
    applyGroupColor(groupEl, fallbackColor);
    return true;
  }

  if (syncMinimalClass && wasMinimal) {
    if (isZenColorName(groupEl.color)) applyGroupColor(groupEl, groupEl.color);
    return true;
  }

  return false;
};

// Strip custom and native color overrides without assigning `groupEl.color = ""`
// (which writes invalid `var(--tab-group-)` inline styles in Zen 1.27b).
export const clearGroupColor = (groupEl) => {
  if (!groupEl?.isConnected) return;
  try {
    groupEl.removeAttribute?.("color");
    removeNativeColorProps(groupEl);
    groupEl.style.removeProperty(GROUP_STYLE_PROPS.gradient);
    groupEl.classList.remove(GROUP_STYLE_CLASSES.hasGradient);
    groupEl.style.removeProperty(GROUP_STYLE_PROPS.icon);
    groupEl.style.removeProperty(GROUP_STYLE_PROPS.iconUrl);
    groupEl.classList.remove(GROUP_STYLE_CLASSES.hasIcon);
    groupEl.classList.remove(GROUP_STYLE_CLASSES.hasCustomIcon);
  } catch (e) {
    console.error(`${LOG} clearGroupColor failed:`, e);
  }
};

/**
 * Walk every folder tab-group and sync Look & Feel styling (`.zao-minimal` +
 * cleared native colors when minimal mode is on, or rule colors/gradients/icons
 * and restored colors for previously-minimal non-rule groups when off).
 *
 * @param workspaceId - scope to one workspace, or pass null/falsy to walk every
 *                      folder tab-group across all workspaces (minimal-style is
 *                      a global pref, so toggles should sync everywhere).
 * @returns number - count of groups whose appearance was synced.
 */
export const syncAllGroupColors = (workspaceId, rules, root = document) => {
  const minimal = isMinimalStyle();
  const safeRules = Array.isArray(rules) ? rules : [];
  const ruleByName = new Map(safeRules.map((r) => [r.name, r]));
  const customIcons = readCustomIconsPref();

  let touched = 0;
  const groups = workspaceId
    ? getWorkspaceFolderGroups(workspaceId)
    : root.querySelectorAll(FOLDER_GROUP_SELECTOR);
  for (const groupEl of groups) {
    const label = groupEl.getAttribute("label");
    const rule = !isUnsetLabel(label) ? ruleByName.get(label) || null : null;
    if (
      applyGroupAppearance(groupEl, rule, {
        minimal,
        customIcons,
        syncMinimalClass: true,
      })
    ) {
      touched++;
    }
  }
  return touched;
};

/**
 * Clear stale `aria-hidden` attributes on tabs nested inside a split-view container
 * after moving that container out of a collapsed folder group.
 * Zen's observer skips nested split-view tabs during reparenting.
 */
export const clearHiddenAttrsOnSplitTabs = (splitEl) => {
  for (const tab of splitEl.querySelectorAll?.(`tab[${ARIA_HIDDEN_ATTR}]`) || []) {
    try { tab.removeAttribute(ARIA_HIDDEN_ATTR); } catch {}
  }
};

/**
 * Resync Zen's empty-tab sentinel and Firefox's cached tab indices after raw
 * DOM moves so `gBrowser.handleTabMove` snapshots accurate previous indices and
 * first-attempt tab drags stay reliable.
 */
export const settleTabList = (stage = "tab-list settle") => {
  try {
    window.gZenWorkspaces?.makeSureEmptyTabIsFirst?.();
    window.gBrowser?.tabContainer?._invalidateCachedTabs?.();
    window.gZenWorkspaces?.updateTabsContainers?.();
    void window.gBrowser?.tabs?.length;
  } catch (e) {
    console.warn(`${LOG} ${stage} failed (non-fatal):`, e);
  }
};

// Eject specific tabs or split-view containers out of whatever folder group
// they're in and park them at the top of `workspaceId`'s tab list. Individual
// tabs nested inside a split view are skipped so split views never get broken.
// Returns the number of items moved.
export const moveTabsToTop = (tabs, workspaceId) => {
  if (!workspaceId || !tabs?.length) {
    console.log(`${LOG} moveTabsToTop: short-circuit - workspaceId=${workspaceId}, tabs=${tabs?.length}`);
    return 0;
  }
  const tabsContainer = getWorkspaceTabsContainer(workspaceId);
  if (!tabsContainer) {
    console.log(`${LOG} moveTabsToTop: tabsContainer not found for workspace ${workspaceId}`);
    return 0;
  }
  // gBrowser.ungroupTab is Firefox's "remove tab from group" API. Without it,
  // raw `tabsContainer.insertBefore` leaves Zen's tab-group bookkeeping
  // intact and Zen re-attaches the tab asynchronously. Call it before the
  // DOM move so both layers stay in sync.
  const ungroupApi = typeof gBrowser?.ungroupTab === "function" ? gBrowser.ungroupTab.bind(gBrowser) : null;
  const topAnchor = tabsContainer.firstChild;
  let moved = 0;
  for (const item of tabs) {
    if (!item?.isConnected) continue;
    const isSplit = isSplitViewContainer(item);
    if (!isSplit && isInsideSplitView(item)) continue;
    try {
      const anchor = topAnchor && topAnchor.parentNode === tabsContainer ? topAnchor : tabsContainer.firstChild;
      if (isSplit) {
        performTabTreeMove(item, () => tabsContainer.insertBefore(item, anchor));
        clearHiddenAttrsOnSplitTabs(item);
        moved++;
        continue;
      }
      if (ungroupApi && closestFolderGroup(item)) {
        try { ungroupApi(item); } catch (e) {
          console.warn(`${LOG} moveTabsToTop: ungroupTab failed for tab, continuing with DOM move:`, e);
        }
      }
      tabsContainer.insertBefore(item, anchor);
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
  const tabsContainer = getWorkspaceTabsContainer(workspaceId);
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
  let cursor = tabsContainer.firstChild?.hasAttribute?.(EMPTY_TAB_ATTR)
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
 * Move every tab (or nested split-view unit) out of any folder tab-group in
 * `workspaceId` whose label isn't in the current rule set to the top of the
 * workspace's tab list, then remove the now-empty group. `keepCollapsed`
 * leaves collapsed groups untouched.
 *
 * @returns {{ dissolved, ungrouped }} where:
 *   dissolved - number of stale groups whose <tab-group> element was removed
 *   ungrouped - number of units (tabs or split-view containers) moved out
 */
export const dissolveStaleGroups = (workspaceId, rules, { keepCollapsed = false } = {}) => {
  if (!workspaceId) return { dissolved: 0, ungrouped: 0 };

  const ruleNames = new Set(rules.map((r) => r.name));
  const tabsContainer = getWorkspaceTabsContainer(workspaceId);
  if (!tabsContainer) {
    console.warn(`${LOG} dissolveStaleGroups: workspace tabsContainer not found`);
    return { dissolved: 0, ungrouped: 0 };
  }

  const groups = getWorkspaceFolderGroups(workspaceId);
  let dissolved = 0;
  let ungrouped = 0;

  for (const groupEl of groups) {
    if (!groupEl.isConnected) continue;
    const label = groupEl.getAttribute("label");
    if (isUnsetLabel(label) || ruleNames.has(label)) continue;
    if (keepCollapsed && groupEl.hasAttribute(COLLAPSED_ATTR)) continue;

    const units = collectGroupMoveUnits(groupEl, workspaceId);
    const wasCollapsed = units.length > 0 && expandIfCollapsed(groupEl);
    ungrouped += moveTabsToTop(units, workspaceId);

    if (groupEl.isConnected && !groupEl.querySelector("tab")) {
      try {
        groupEl.remove();
        dissolved++;
        console.log(`${LOG} dissolved stale group "${label}" (${units.length} item(s) -> top of list)`);
      } catch (e) {
        console.error(`${LOG} error removing stale group "${label}":`, e);
      }
    } else if (wasCollapsed && groupEl.isConnected) {
      collapseGroup(groupEl);
    }
  }

  return { dissolved, ungrouped };
};

const unwrapToDirectChild = (container, node) => {
  let cur = node;
  while (cur && cur.parentNode && cur.parentNode !== container) {
    cur = cur.parentNode;
  }
  return cur && cur.parentNode === container ? cur : null;
};

/**
 * Find a DOM-safe `insertBefore` direct child of `workspaceId`'s `tabsContainer`
 * for `gBrowser.addTabGroup`.
 *
 * Zen 1.27b calls `insertBefore.before(group)` unconditionally (throwing
 * TypeError on `null`) and does not unwrap `insertBefore` if it lives inside a
 * group or split view. Unwraps an optional `candidate`, otherwise prefers
 * `#tabbrowser-arrowscrollbox-periphery` (appending new groups beneath ungrouped
 * tabs), then the first folder `<tab-group>`, then the last/first direct child,
 * returning `null` only when `tabsContainer` is missing or empty.
 *
 * @returns {Element|null}
 */
export const findSafeInsertAnchor = (workspaceId, candidate = null) => {
  const tabsContainer = getWorkspaceTabsContainer(workspaceId);
  if (!tabsContainer) return null;

  if (candidate) {
    const unwrapped = unwrapToDirectChild(tabsContainer, candidate);
    if (unwrapped && !isGroupOrSplitContainer(unwrapped)) return unwrapped;
  }

  const children = Array.from(tabsContainer.children || []);
  const periphery = children.find((el) => el.id === "tabbrowser-arrowscrollbox-periphery");
  if (periphery) return periphery;

  const firstFolderGroup = children.find((el) => isFolderGroup(el));
  if (firstFolderGroup) return firstFolderGroup;

  return (
    children[children.length - 1] ||
    tabsContainer.lastChild ||
    tabsContainer.firstChild ||
    null
  );
};

/**
 * Create a top-level folder `<tab-group>` in `workspaceId` anchored outside any
 * enclosing group, then apply Look & Feel appearance (minimal mode, rule style,
 * or fallback color). Returns `{ group, error }` without throwing on missing
 * anchors or null `addTabGroup` results.
 */
export const createWorkspaceTabGroup = (
  tabs,
  label,
  workspaceId,
  { rule = null, color = "", appearanceOpts = {} } = {},
) => {
  const insertBefore = findSafeInsertAnchor(workspaceId);
  if (!insertBefore) {
    return { group: null, error: "Could not find safe insert anchor in workspace" };
  }
  const opts = color ? { label, insertBefore, color } : { label, insertBefore };
  const newGroup = gBrowser.addTabGroup(tabs, opts);
  if (!newGroup) {
    return { group: null, error: "addTabGroup returned null" };
  }
  applyGroupAppearance(newGroup, rule, {
    fallbackColor: color,
    syncMinimalClass: true,
    ...appearanceOpts,
  });
  return { group: newGroup, error: null };
};

/**
 * Snapshot non-empty named folder `<tab-group>` elements in `workspaceId` as
 * live AI target descriptors (`{ name, domains, isLiveGroup: true }`).
 * Excludes names in `excludeNames` and deduplicates labels case-insensitively,
 * skipping disconnected, unnamed, or empty groups and sampling up to
 * `maxDomains` unique normalized hostnames per group.
 */
export const collectLiveWorkspaceGroups = (
  workspaceId,
  excludeNames = new Set(),
  maxDomains = 6,
) => {
  if (!workspaceId) return [];
  const excludedLower = new Set(
    Array.from(excludeNames || [], (name) => String(name || "").trim().toLowerCase()).filter(Boolean),
  );
  const seenLabels = new Set();
  const liveGroups = [];

  for (const groupEl of getWorkspaceFolderGroups(workspaceId)) {
    if (!groupEl?.isConnected) continue;
    const rawLabel = groupEl.getAttribute?.("label") || "";
    if (isUnsetLabel(rawLabel)) continue;
    const labelLower = rawLabel.trim().toLowerCase();
    if (!labelLower || seenLabels.has(labelLower) || excludedLower.has(labelLower)) continue;

    const tabs = Array.from(groupEl.querySelectorAll?.("tab") || []).filter(
      (tab) => tab?.isConnected && !tab.closing,
    );
    if (tabs.length === 0) continue;

    seenLabels.add(labelLower);
    const domains = [];
    const seenDomains = new Set();
    for (const tab of tabs) {
      const host = getHostname(getTabUrl(tab));
      if (!host || seenDomains.has(host)) continue;
      seenDomains.add(host);
      domains.push(host);
      if (domains.length >= maxDomains) break;
    }

    liveGroups.push({ name: rawLabel, domains, isLiveGroup: true });
  }

  return liveGroups;
};

/**
 * Remove empty folder `<tab-group>` elements. When `workspaceId` is provided,
 * walks only direct folder children of that workspace's `tabsContainer`; never
 * removes split-view containers.
 *
 * @returns {number} count of group elements removed.
 */
export const dissolveEmptyGroups = (workspaceId) => {
  const groups = workspaceId
    ? getWorkspaceFolderGroups(workspaceId)
    : Array.from(document.querySelectorAll(FOLDER_GROUP_SELECTOR));
  let removed = 0;
  for (const groupEl of groups) {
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
 * Merge folder tab-groups in `workspaceId` that share a label.
 * First DOM-order occurrence is the canonical winner; tabs and nested
 * split-view containers from later duplicates move into it (split views move
 * intact as whole units), then empty duplicates are removed. With
 * `keepCollapsed`, a merge involving any collapsed copy ends collapsed, so the
 * break-up pass still skips it.
 *
 * @returns {{ mergedLabels, tabsMoved }}
 */
export const consolidateDuplicateGroups = (workspaceId, { keepCollapsed = false } = {}) => {
  if (!workspaceId) return { mergedLabels: 0, tabsMoved: 0 };

  const groups = getWorkspaceFolderGroups(workspaceId);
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
    const canonicalContainer = getGroupBodyContainer(canonical);
    const wasCollapsed = expandIfCollapsed(canonical);
    let movedThisLabel = 0;
    let dupProtected = false;

    for (let i = 1; i < groupEls.length; i++) {
      const dup = groupEls[i];
      if (!dup.isConnected) continue;

      const dupUnits = collectGroupMoveUnits(dup, workspaceId);
      const dupWasCollapsed = dupUnits.length > 0 && expandIfCollapsed(dup);
      dupProtected ||= dupWasCollapsed;
      for (const unit of dupUnits) {
        if (!unit.isConnected) continue;
        try {
          if (isSplitViewContainer(unit)) {
            performTabTreeMove(unit, () => canonicalContainer.appendChild(unit));
            if (!wasCollapsed) clearHiddenAttrsOnSplitTabs(unit);
          } else {
            gBrowser.moveTabToExistingGroup(unit, canonical);
          }
          movedThisLabel++;
        } catch (e) {
          console.error(`${LOG} error merging tab into "${label}":`, e);
        }
      }

      if (dup.isConnected && !dup.querySelector("tab")) {
        try { dup.remove(); } catch (e) {
          console.error(`${LOG} error removing empty duplicate "${label}":`, e);
        }
      } else if (dupWasCollapsed && dup.isConnected) {
        collapseGroup(dup);
      }
    }

    if (wasCollapsed || (keepCollapsed && dupProtected)) collapseGroup(canonical);
    mergedLabels++;
    totalTabsMoved += movedThisLabel;
    console.log(`${LOG} consolidated ${groupEls.length} "${label}" groups -> 1 (moved ${movedThisLabel} item(s))`);
  }

  return { mergedLabels, tabsMoved: totalTabsMoved };
};

/**
 * Wrap DOM moves in Firefox/Zen's `handleTabMove` when available so SessionStore
 * and ZenWindowSync observe `TabMove`/`TabGroupMoved` even without group changes.
 * Skips the wrapper for empty containers because `Tabbrowser.#handleTabMove`
 * reads `previousTabStates[0].tabIndex` unconditionally.
 */
export const performTabTreeMove = (element, domMoveFn) => {
  const browser = globalThis.gBrowser;
  const moveApi =
    typeof browser?.handleTabMove === "function" // dupe:allow JS typeof operator tag
      ? browser.handleTabMove.bind(browser)
      : typeof browser?.zenHandleTabMove === "function"
        ? browser.zenHandleTabMove.bind(browser)
        : null;
  const tag = element?.tagName?.toLowerCase();
  const isContainer = tag === TAB_GROUP_TAG || tag === "tab-split-view-wrapper";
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
    el.tagName?.toLowerCase() === TAB_GROUP_TAG &&
    !el.pinned &&
    !el.hasAttribute("split-view-group") &&
    el.querySelector(`tab[zen-workspace-id="${escapedWs}"]`)
  );

/**
 * Walk `orderedEls` right-to-left, moving each out-of-place element directly
 * before `nextAnchor` (starting at `endAnchor`). Advances `nextAnchor` only when
 * `el` lands in place so a thrown move never drags earlier siblings off course.
 */
export const reorderChildrenBeforeAnchor = (parent, orderedEls, endAnchor, move, describeError) => {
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
  const tabsContainer = opts.tabsContainer ?? getWorkspaceTabsContainer(workspaceId);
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
    } else if (isSplitViewContainer(el)) {
      const innerTabs = Array.from(
        el.querySelectorAll(`tab[zen-workspace-id="${escapedWs}"]`)
      ).filter((t) => isMovableGroupTab(t, workspaceId, { allowSplitView: true }));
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
  const tabsContainer = opts.tabsContainer ?? getWorkspaceTabsContainer(workspaceId);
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

    const container = getGroupBodyContainer(groupEl);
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
