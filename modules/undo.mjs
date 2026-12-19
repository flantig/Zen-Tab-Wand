// Zen Tab Wand - per-workspace transactional layout-only undo.
// Captures pre-organize DOM layout (order, group membership, label, color,
// collapsed state) using WeakRef handles and restores surviving items without
// touching saved rules prefs.

import {
  LOG,
  ZEN_UNSET_LABEL,
  closestFolderGroup,
  isUnsetLabel,
  isValidHex,
  isZenColorName,
} from "./config.mjs";
import {
  GROUP_STYLE_CLASSES,
  GROUP_STYLE_PROPS,
  applyGroupColor,
  clearGroupColor,
  clearHiddenAttrsOnSplitTabs,
  collapseGroup,
  collectGroupMoveUnits,
  dissolveEmptyGroups,
  expandIfCollapsed,
  findSafeInsertAnchor,
  getGroupBodyContainer,
  getWorkspaceFolderGroups,
  getWorkspaceTabsContainer,
  isSplitViewContainer,
  performTabTreeMove,
  persistGroupCollapsedState,
  reorderChildrenBeforeAnchor,
  settleTabList,
} from "./groups.mjs";
import {
  COLLAPSED_ATTR,
  EMPTY_TAB_ATTR,
  TAB_GROUP_TAG,
  isEligibleTabElement,
} from "./tabs.mjs";
import { getActiveRun } from "./click-handler.mjs";

const undoByWorkspace = new Map();
const nodeTokens = new WeakMap();
let nextNodeToken = 1;
let undoDepth = 0;

const tokenForNode = (node) => {
  let token = nodeTokens.get(node);
  if (!token) {
    token = nextNodeToken++;
    nodeTokens.set(node, token);
  }
  return token;
};

const isFolderGroupElement = (el) =>
  Boolean(
    el?.isConnected &&
    el.tagName?.toLowerCase() === TAB_GROUP_TAG &&
    !isSplitViewContainer(el),
  );

const isProtectedTopNode = (el) =>
  Boolean(
    el?.hasAttribute?.(EMPTY_TAB_ATTR) ||
    el?.pinned ||
    el?.hasAttribute?.("zen-essential") ||
    el?.hasAttribute?.("zen-glance-tab"),
  );

const readStyleProp = (el, prop) =>
  el?.style?.getPropertyValue?.(prop)?.trim() || "";

const hasClass = (el, cls) =>
  Boolean(el?.classList?.contains?.(cls));

const setOrRemoveProp = (el, prop, value) => {
  if (!el?.style) return;
  try {
    if (value) el.style.setProperty(prop, value);
    else el.style.removeProperty(prop);
  } catch {}
};

const setOrRemoveClass = (el, cls, on) => {
  if (!el?.classList) return;
  try {
    if (on) el.classList.add(cls);
    else el.classList.remove(cls);
  } catch {}
};

const normalizeGroupLabel = (raw) => {
  if (isUnsetLabel(raw)) return "";
  const str = typeof raw === "string" ? raw : "";
  return str.replaceAll(ZEN_UNSET_LABEL, "") ? str : "";
};

// Treat inline --tab-group-color as the source of truth because applyGroupColor()
// leaves any prior named color in place on hex overrides and Zen 1.27b stores
// group.color in a private #colorCode that survives clearGroupColor().
const readGroupAppearance = (groupEl) => {
  const inlineColor = readStyleProp(groupEl, GROUP_STYLE_PROPS.color);
  const rawNamed = groupEl?.color || groupEl?.getAttribute?.("color") || "";
  const namedColor = typeof rawNamed === "string" ? rawNamed.trim() : "";
  let color = "";
  if (isValidHex(inlineColor)) {
    color = inlineColor;
  } else if (inlineColor && isZenColorName(namedColor)) {
    color = namedColor;
  }

  const gradient = readStyleProp(groupEl, GROUP_STYLE_PROPS.gradient);
  const hasGradient = hasClass(groupEl, GROUP_STYLE_CLASSES.hasGradient);
  const icon = readStyleProp(groupEl, GROUP_STYLE_PROPS.icon);
  const iconUrl = readStyleProp(groupEl, GROUP_STYLE_PROPS.iconUrl);
  const hasIcon = hasClass(groupEl, GROUP_STYLE_CLASSES.hasIcon);
  const hasCustomIcon = hasClass(groupEl, GROUP_STYLE_CLASSES.hasCustomIcon);
  const minimal = hasClass(groupEl, GROUP_STYLE_CLASSES.minimal);

  return {
    color,
    inlineColor,
    gradient,
    hasGradient,
    icon,
    iconUrl,
    hasIcon,
    hasCustomIcon,
    minimal,
    appearanceKey: JSON.stringify([
      color,
      inlineColor,
      gradient,
      hasGradient ? 1 : 0,
      icon,
      iconUrl,
      hasIcon ? 1 : 0,
      hasCustomIcon ? 1 : 0,
      minimal ? 1 : 0,
    ]),
  };
};

// Restore label via the element's `label` setter so Zen updates internal state,
// ARIA, and tooltip together; fall back to setAttribute only when unavailable.
const applyCapturedGroupMeta = (groupEl, entry) => {
  if (typeof entry.label === "string") {
    const currentLabel = normalizeGroupLabel(groupEl.getAttribute?.("label"));
    if (entry.label !== currentLabel) {
      let didSetLabel = false;
      try {
        if ("label" in groupEl) {
          groupEl.label = entry.label;
          didSetLabel = true;
        }
      } catch {}
      if (!didSetLabel) {
        try { groupEl.setAttribute("label", entry.label); } catch {}
        const labelEl = groupEl.querySelector?.(".tab-group-label");
        if (labelEl) labelEl.textContent = entry.label;
      }
    }
  }

  // clearGroupColor removes the `color` attribute and all 7 native CSS vars
  // without assigning `groupEl.color = ""` (avoids invalid `var(--tab-group-)`).
  clearGroupColor(groupEl);
  if (entry.color) {
    applyGroupColor(groupEl, entry.color);
  }

  setOrRemoveProp(groupEl, GROUP_STYLE_PROPS.gradient, entry.gradient);
  setOrRemoveClass(groupEl, GROUP_STYLE_CLASSES.hasGradient, entry.hasGradient);
  setOrRemoveProp(groupEl, GROUP_STYLE_PROPS.icon, entry.icon);
  setOrRemoveProp(groupEl, GROUP_STYLE_PROPS.iconUrl, entry.iconUrl);
  setOrRemoveClass(groupEl, GROUP_STYLE_CLASSES.hasIcon, entry.hasIcon);
  setOrRemoveClass(groupEl, GROUP_STYLE_CLASSES.hasCustomIcon, entry.hasCustomIcon);
  setOrRemoveClass(groupEl, GROUP_STYLE_CLASSES.minimal, entry.minimal);
};

const captureSplitEntry = (splitEl, workspaceId) => {
  if (!isSplitViewContainer(splitEl)) return null;
  const innerTabs = Array.from(splitEl.querySelectorAll?.("tab") || []).filter((t) =>
    isEligibleTabElement(t, workspaceId, { allowSplitView: true }),
  );
  if (innerTabs.length === 0) return null;
  const tabToks = innerTabs.map(tokenForNode).join(",");
  return {
    entry: {
      kind: "split",
      ref: new WeakRef(splitEl),
      tabRefs: innerTabs.map((t) => new WeakRef(t)),
    },
    sig: `S:${tokenForNode(splitEl)}[${tabToks}]`,
  };
};

const resolveSurvivingUnit = (entry, workspaceId, tabsContainer) => {
  if (entry.kind === "tab") {
    const tab = entry.ref.deref();
    const ok =
      isEligibleTabElement(tab, workspaceId, { allowSplitView: false }) &&
      tabsContainer.contains(tab);
    return ok ? { kind: "tab", el: tab } : null;
  }

  if (entry.kind === "split") {
    const splitEl = entry.ref.deref();
    if (!splitEl?.isConnected || !isSplitViewContainer(splitEl) || !tabsContainer.contains(splitEl)) {
      return null;
    }
    const hasLiveTab = entry.tabRefs.some((ref) => {
      const tab = ref.deref();
      return (
        isEligibleTabElement(tab, workspaceId, { allowSplitView: true }) &&
        splitEl.contains(tab)
      );
    });
    return hasLiveTab ? { kind: "split", el: splitEl } : null;
  }

  return null;
};

const snapshotHasLiveTab = (snapshot, workspaceId, tabsContainer) => {
  for (const item of snapshot.items) {
    if (item.kind === "group") {
      if (item.members.some((m) => resolveSurvivingUnit(m, workspaceId, tabsContainer))) {
        return true;
      }
      continue;
    }
    if (resolveSurvivingUnit(item, workspaceId, tabsContainer)) {
      return true;
    }
  }
  return false;
};

// Start anchor scans strictly after protected nodes (empty tab, pinned,
// essential, glance) so Undo never places restored items ahead of them even if
// an earlier moveTabsToTop/addTabGroup temporarily pushed them past index 0.
const findAnchorStartIndex = (children) => {
  let lastProtected = -1;
  for (let i = 0; i < children.length; i++) {
    if (isProtectedTopNode(children[i])) lastProtected = i;
  }
  return lastProtected + 1;
};

// Return the first child after protected nodes that is not part of `managedSet`.
const findTopLevelEndAnchor = (tabsContainer, managedSet) => {
  const children = Array.from(tabsContainer.children || []);
  for (let i = findAnchorStartIndex(children); i < children.length; i++) {
    if (!managedSet.has(children[i])) return children[i];
  }
  return null;
};

// Prefer a non-group/non-split direct child strictly after protected nodes so
// Zen's addTabGroup never nests a recreated group or displaces zen-empty-tab.
const findSafePostProtectedAnchor = (workspaceId, tabsContainer, managedSet) => {
  const children = Array.from(tabsContainer.children || []);
  const startIdx = findAnchorStartIndex(children);
  for (let i = startIdx; i < children.length; i++) {
    const child = children[i];
    if (!managedSet.has(child) && !isFolderGroupElement(child) && !isSplitViewContainer(child)) {
      return child;
    }
  }
  for (let i = startIdx; i < children.length; i++) {
    const child = children[i];
    if (!isFolderGroupElement(child) && !isSplitViewContainer(child)) {
      return child;
    }
  }
  return findSafeInsertAnchor(workspaceId);
};

// Compute the anchor immediately after the contiguous run of `memberEls` inside
// `groupContainer` so group chrome and non-snapshot tabs stay undisturbed.
const findGroupRunEndAnchor = (groupContainer, memberEls) => {
  const children = Array.from(groupContainer.children || []);
  const memberSet = new Set(memberEls);
  const firstIdx = children.findIndex((el) => memberSet.has(el));
  if (firstIdx < 0) return null;
  for (let i = firstIdx + 1; i < children.length; i++) {
    if (!memberSet.has(children[i])) return children[i];
  }
  return null;
};

/**
 * Capture a WeakRef layout snapshot of `workspaceId`'s eligible top-level tabs,
 * split-view containers, and folder groups before an organize pass mutates DOM.
 * Returns `null` when the workspace or its `tabsContainer` cannot be resolved.
 */
export const captureWorkspaceSnapshot = (workspaceId) => {
  if (!workspaceId) return null;
  const tabsContainer = getWorkspaceTabsContainer(workspaceId);
  if (!tabsContainer) return null;

  const items = [];
  const sigs = [];

  for (const child of Array.from(tabsContainer.children || [])) {
    if (isEligibleTabElement(child, workspaceId, { allowSplitView: false })) {
      items.push({ kind: "tab", ref: new WeakRef(child) });
      sigs.push(`T:${tokenForNode(child)}`);
      continue;
    }

    const splitCaptured = captureSplitEntry(child, workspaceId);
    if (splitCaptured) {
      items.push(splitCaptured.entry);
      sigs.push(splitCaptured.sig);
      continue;
    }

    if (!isFolderGroupElement(child)) continue;
    const units = collectGroupMoveUnits(child, workspaceId);
    if (units.length === 0) continue;

    const members = [];
    const memberSigs = [];
    for (const unit of units) {
      const nestedSplit = captureSplitEntry(unit, workspaceId);
      if (nestedSplit) {
        members.push(nestedSplit.entry);
        memberSigs.push(nestedSplit.sig);
      } else if (isEligibleTabElement(unit, workspaceId, { allowSplitView: false })) {
        members.push({ kind: "tab", ref: new WeakRef(unit) });
        memberSigs.push(`T:${tokenForNode(unit)}`);
      }
    }
    if (members.length === 0) continue;

    const label = normalizeGroupLabel(child.getAttribute?.("label"));
    const appearance = readGroupAppearance(child);
    const collapsed = Boolean(child.hasAttribute?.(COLLAPSED_ATTR));
    items.push({
      kind: "group",
      ref: new WeakRef(child),
      label,
      ...appearance,
      collapsed,
      members,
    });
    sigs.push(
      `G:${tokenForNode(child)}|${JSON.stringify(label)}|${appearance.appearanceKey}|${collapsed ? 1 : 0}[${memberSigs.join(",")}]`,
    );
  }

  return {
    workspaceId,
    items,
    signature: sigs.join(";"),
  };
};

/**
 * Store `preSnapshot` as the depth-1 undo target for `workspaceId` only when the
 * post-run layout signature differs from `preSnapshot.signature`. Never records
 * no-op runs or overwrites a valid prior snapshot with an unchanged layout.
 */
export const commitUndoSnapshotIfChanged = (workspaceId, preSnapshot) => {
  if (!workspaceId || !preSnapshot) return false;
  const postSnapshot = captureWorkspaceSnapshot(workspaceId);
  if (!postSnapshot || postSnapshot.signature === preSnapshot.signature) {
    return false;
  }
  undoByWorkspace.set(workspaceId, preSnapshot);
  return true;
};

/**
 * Return true when `workspaceId` has a stored undo snapshot containing at least
 * one surviving eligible tab inside its `tabsContainer`. Automatically prunes
 * stale snapshots whose captured tabs are all gone or ineligible.
 */
export const hasUndoSnapshot = (workspaceId) => {
  if (!workspaceId) return false;
  const snapshot = undoByWorkspace.get(workspaceId);
  if (!snapshot) return false;
  const tabsContainer = getWorkspaceTabsContainer(workspaceId);
  if (!tabsContainer || !snapshotHasLiveTab(snapshot, workspaceId, tabsContainer)) {
    undoByWorkspace.delete(workspaceId);
    return false;
  }
  return true;
};

/**
 * Remove any stored undo snapshot for `workspaceId`.
 */
export const clearUndoSnapshot = (workspaceId) => {
  undoByWorkspace.delete(workspaceId);
};

/**
 * Clear all stored undo snapshots across workspaces for test isolation.
 */
export const resetUndoSnapshotsForTests = () => {
  undoByWorkspace.clear();
};

/**
 * Return true while `undoLastOrganize` is mutating DOM so `TabGroupCreate` hooks
 * skip deferred rule color/collapse restoration on recreated groups.
 */
export const isUndoInProgress = () => undoDepth > 0;

/**
 * Restore the last pre-organize DOM layout snapshot for `workspaceId` without
 * modifying saved rules. Consumes the depth-1 snapshot immediately when idle;
 * returns `{ undone: false, reason: "busy" }` without consuming if a run is live.
 */
export const undoLastOrganize = (workspaceId, deps = {}) => {
  if (getActiveRun()) {
    return { undone: false, reason: "busy" };
  }
  const snapshot = undoByWorkspace.get(workspaceId);
  if (!snapshot) {
    return { undone: false, reason: "empty" };
  }
  const tabsContainer = getWorkspaceTabsContainer(workspaceId);
  if (!tabsContainer) {
    return { undone: false, reason: "no-container" };
  }
  undoByWorkspace.delete(workspaceId);

  const browser = deps.gBrowser ?? globalThis.gBrowser;
  let restoredGroups = 0;
  let restoredUnits = 0;
  let skipped = 0;

  undoDepth++;
  try {
    const plan = [];
    const survivingMemberEls = new Set();

    for (const item of snapshot.items) {
      if (item.kind !== "group") {
        const unit = resolveSurvivingUnit(item, workspaceId, tabsContainer);
        if (unit) {
          plan.push({ kind: unit.kind, el: unit.el });
          survivingMemberEls.add(unit.el);
        } else {
          skipped++;
        }
        continue;
      }

      const survivingMembers = [];
      for (const member of item.members) {
        const unit = resolveSurvivingUnit(member, workspaceId, tabsContainer);
        if (unit) {
          survivingMembers.push(unit);
          survivingMemberEls.add(unit.el);
        } else {
          skipped++;
        }
      }
      if (survivingMembers.length > 0) {
        plan.push({ kind: "group", entry: item, members: survivingMembers });
      }
    }

    // Expand collapsed current groups that hold surviving units (or will be
    // reused) so Zen clears aria-hidden before reparenting.
    for (const groupEl of getWorkspaceFolderGroups(workspaceId)) {
      if (!groupEl.hasAttribute?.(COLLAPSED_ATTR)) continue;
      const holdsSurviving = Array.from(survivingMemberEls).some((el) =>
        groupEl.contains?.(el),
      );
      if (holdsSurviving) expandIfCollapsed(groupEl);
    }

    const topLevelOrder = [];
    const groupStates = [];

    for (const slot of plan) {
      if (slot.kind !== "group") {
        topLevelOrder.push(slot);
        continue;
      }

      const { entry, members } = slot;
      let groupEl = entry.ref.deref();
      const canReuse =
        groupEl?.isConnected &&
        tabsContainer.contains(groupEl) &&
        isFolderGroupElement(groupEl) &&
        Boolean(groupEl.querySelector?.("tab"));

      if (!canReuse) {
        // Zen 1.27b addTabGroup([], opts) removes the group and returns null,
        // so pass both plain tabs and split-view containers together.
        const allMembers = members.map((m) => m.el);
        const safeAnchor = findSafePostProtectedAnchor(
          workspaceId,
          tabsContainer,
          new Set(topLevelOrder.map((t) => t.el)),
        );
        const opts = {
          insertBefore: safeAnchor,
          label: entry.label,
          ...(isZenColorName(entry.color) ? { color: entry.color } : {}),
        };
        try {
          groupEl = browser?.addTabGroup?.(allMembers, opts) || null;
        } catch (e) {
          console.warn(
            `${LOG} undo: failed recreating group "${entry.label || "(unnamed)"}" (keeping members intact):`,
            e,
          );
          groupEl = null;
        }
      }

      if (!groupEl?.isConnected) {
        // Recover both surviving plain tabs and split views to top level so
        // nothing stays stranded in a post-organize group.
        for (const member of members) {
          topLevelOrder.push(member);
        }
        continue;
      }

      expandIfCollapsed(groupEl);
      applyCapturedGroupMeta(groupEl, entry);

      const groupContainer = getGroupBodyContainer(groupEl);
      for (const member of members) {
        if (member.kind === "tab") {
          if (closestFolderGroup(member.el) !== groupEl) {
            browser?.moveTabToExistingGroup?.(member.el, groupEl);
          }
          restoredUnits++;
        } else {
          if (member.el.parentNode !== groupContainer) {
            performTabTreeMove(member.el, () => groupContainer.appendChild(member.el));
          }
          clearHiddenAttrsOnSplitTabs(member.el);
          restoredUnits++;
        }
      }

      const orderedMemberEls = members.map((m) => m.el);
      const groupEndAnchor = findGroupRunEndAnchor(groupContainer, orderedMemberEls);
      reorderChildrenBeforeAnchor(
        groupContainer,
        orderedMemberEls,
        groupEndAnchor,
        performTabTreeMove,
        () => `undo: failed reordering member in "${entry.label || "(unnamed)"}"`,
      );

      restoredGroups++;
      groupStates.push({ groupEl, collapsed: entry.collapsed });
      topLevelOrder.push({ kind: "group", el: groupEl });
    }

    const topManagedSet = new Set(topLevelOrder.map((slot) => slot.el));
    const topInsertAnchor = findSafePostProtectedAnchor(
      workspaceId,
      tabsContainer,
      topManagedSet,
    );

    for (const slot of topLevelOrder) {
      if (slot.kind === "tab") {
        if (closestFolderGroup(slot.el)) {
          browser?.ungroupTab?.(slot.el);
        }
        restoredUnits++;
      } else if (slot.kind === "split") {
        if (slot.el.parentNode !== tabsContainer) {
          performTabTreeMove(slot.el, () =>
            tabsContainer.insertBefore(slot.el, topInsertAnchor),
          );
        }
        clearHiddenAttrsOnSplitTabs(slot.el);
        restoredUnits++;
      }
    }

    // Remove now-empty groups (e.g. AI-created groups whose tabs moved back)
    // before anchoring top-level ordering so they cannot skew the anchor scan.
    dissolveEmptyGroups(workspaceId);

    const orderedTopEls = topLevelOrder.map((slot) => slot.el);
    const endAnchor = findTopLevelEndAnchor(tabsContainer, topManagedSet);
    reorderChildrenBeforeAnchor(
      tabsContainer,
      orderedTopEls,
      endAnchor,
      performTabTreeMove,
      (el) => `undo: failed reordering top-level ${el.tagName?.toLowerCase() || "node"}`,
    );

    for (const { groupEl, collapsed } of groupStates) {
      if (!groupEl.isConnected) continue;
      if (collapsed) collapseGroup(groupEl);
      else expandIfCollapsed(groupEl);
      persistGroupCollapsedState(groupEl);
    }

    settleTabList("undo tab-list settle");
  } finally {
    undoDepth--;
  }

  return { undone: true, restoredGroups, restoredUnits, skipped };
};
