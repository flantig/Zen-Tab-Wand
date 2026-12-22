// Zen Tab Wand - pure preview modal plan state, grouping, and stats engine.
// Zero imports and zero DOM/Firefox globals so both preview-modal.mjs and
// Node unit tests share one authoritative implementation.

export const MAX_LABEL = 48;
export const isExplicitSkip = (value) => typeof value === "string" && /^(none|skipped)$/i.test(value.trim());

/**
 * Bound a model-chosen or user-typed group name: returns it trimmed, or
 * "" when it is missing, a skip word, over 48 characters or has control characters.
 */
export const cleanGroupName = (value) => {
  if (typeof value !== "string" || isExplicitSkip(value)) return "";
  const name = value.trim();
  return name.length > MAX_LABEL || /[\u0000-\u001f\u007f]/.test(name) ? "" : name;
};

export const LOCAL_PAGE_LABEL = "local page";
const STRIPPED_HOST_PREFIXES = ["www.", "m.", "mobile.", "en."];
const GROUP_KIND_NEW = "new";
const GROUP_KIND_EXISTING = "existing";
export const REASSIGN_MODE_PLANNED = "planned";

const getTabInfo = (entry) => (entry && entry.tabInfo ? entry.tabInfo : entry);

const getExactHost = (entry) => {
  const info = getTabInfo(entry);
  return typeof info?.hostname === "string" ? info.hostname : "";
};

const isGroupActive = (group) =>
  Boolean(group) && group.kept !== false && (group.tabs || []).some((t) => t.kept !== false);

export const plural = (count, word, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;

// "a", "a and b", "a, b, and c" (Oxford comma) for subtitle clauses.
const joinList = (parts) =>
  parts.length < 3 ? parts.join(" and ") : `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}`;

/** Check whether a tab has an HTTP or HTTPS URL before using its web metadata. */
export const isHttpUrl = (url) =>
  typeof url === "string" && (url.startsWith("http://") || url.startsWith("https://"));

// Only web hosts are ever written to rules, so only they count as saves.
const canSaveHost = (entry) =>
  entry.kept !== false && Boolean(getExactHost(entry)) && isHttpUrl(getTabInfo(entry).url);

const finalizeTabToggle = (group) => {
  group.kept = (group.tabs || []).some((t) => t.kept !== false);
  group.prevKeptTabs = null;
};

const createTabTracker = () => {
  const refs = new Set();
  const tabRefs = new Set();
  const ids = new Set();

  const keyId = (info) => {
    if (info?.tabId !== undefined && info.tabId !== null) return info.tabId;
    if (info?.id !== undefined && info.id !== null) return info.id;
    return undefined;
  };

  return {
    add(tabInfo) {
      if (!tabInfo || typeof tabInfo !== "object") return;
      refs.add(tabInfo);
      const domTab = tabInfo._tab || tabInfo.tab;
      if (domTab) tabRefs.add(domTab);
      const id = keyId(tabInfo);
      if (id !== undefined) ids.add(id);
    },
    has(tabInfo) {
      if (!tabInfo || typeof tabInfo !== "object") return false;
      if (refs.has(tabInfo)) return true;
      const domTab = tabInfo._tab || tabInfo.tab;
      if (domTab && tabRefs.has(domTab)) return true;
      const id = keyId(tabInfo);
      return id !== undefined && ids.has(id);
    },
  };
};

/**
 * Format a hostname for compact display inside preview domain pills.
 * Strips only leading www., m., mobile., or en. prefixes when 3+ labels exist
 * and at least 2 non-empty labels remain. Preserves news. and app subdomains,
 * and maps empty or blank hostnames to "local page".
 */
export const shortenHost = (rawHostname) => {
  let host = String(rawHostname || "").trim();
  if (!host) return LOCAL_PAGE_LABEL;
  for (;;) {
    const lower = host.toLowerCase();
    if (lower.split(".").length < 3) break;
    const prefix = STRIPPED_HOST_PREFIXES.find((p) => lower.startsWith(p));
    if (!prefix) break;
    const next = host.slice(prefix.length);
    if (next.split(".").filter(Boolean).length < 2) break;
    host = next;
  }
  return host;
};

/**
 * Cluster tabs by exact unmutated `tabInfo.hostname` (using "" for local pages).
 * Accepts either normalized `{ tabInfo, kept }` entries or raw TabInfo objects,
 * preserves first-seen order and original indices, and attaches display labels
 * via `shortenHost` without merging distinct hosts that shorten alike.
 */
export const groupTabsByDomain = (tabs = []) => {
  const byHost = new Map();
  for (let tabIdx = 0; tabIdx < tabs.length; tabIdx++) {
    const entry = tabs[tabIdx];
    const exactHost = getExactHost(entry);
    if (!byHost.has(exactHost)) {
      byHost.set(exactHost, {
        exactHost,
        shortHost: shortenHost(exactHost),
        tabs: [],
        keptCount: 0,
        totalCount: 0,
      });
    }
    const cluster = byHost.get(exactHost);
    const kept = entry?.kept !== false;
    cluster.tabs.push({
      tabIdx,
      tabInfo: getTabInfo(entry),
      kept,
    });
    cluster.totalCount++;
    if (kept) cluster.keptCount++;
  }
  return [...byHost.values()];
};

/**
 * Convert a raw plan (`newGroups`, `assignedToExisting`, `rulePatches`, `skipped`)
 * into mutable preview state without mutating the input arrays or TabInfo objects.
 * Existing assignments are grouped case-insensitively by target group name while
 * preserving first-seen casing.
 */
export const createPlanState = (plan = {}) => {
  const newGroups = (plan.newGroups || []).map((g) => ({
    name: g.name,
    kind: GROUP_KIND_NEW,
    kept: true,
    prevKeptTabs: null,
    tabs: (g.tabs || []).map((tabInfo) => ({ tabInfo, kept: true })),
  }));

  const existingByLower = new Map();
  for (const item of plan.assignedToExisting || []) {
    const name = String(item?.groupName || "").trim();
    if (!name) continue;
    const lower = name.toLowerCase();
    if (!existingByLower.has(lower)) {
      existingByLower.set(lower, {
        name,
        kind: GROUP_KIND_EXISTING,
        kept: true,
        prevKeptTabs: null,
        tabs: [],
      });
    }
    const tabEntry = { tabInfo: item.tabInfo, kept: true };
    if (item.similarity !== undefined) tabEntry.similarity = item.similarity;
    existingByLower.get(lower).tabs.push(tabEntry);
  }

  const rulePatches = (plan.rulePatches || []).map((patch) => ({
    groupName: patch.groupName,
    kept: true,
    titleTerms: (patch.titleTerms || []).map((t) => ({ ...t, skipped: Boolean(t.skipped) })),
  }));

  return {
    newGroups,
    existingGroups: [...existingByLower.values()],
    rulePatches,
    skipped: [...(plan.skipped || [])],
    unsorted: [...(plan.unsorted || [])],
    mergeFailed: Boolean(plan.mergeFailed),
  };
};

/**
 * Toggle an entire group row between kept and skipped.
 * Turning an active row off snapshots per-tab keep flags in `prevKeptTabs`.
 * Turning a skipped row on restores `prevKeptTabs` when valid and non-empty,
 * otherwise enables all tabs, and clears `prevKeptTabs`.
 */
export const toggleGroupRow = (group) => {
  if (!group) return false;
  const tabs = group.tabs || [];
  if (group.kept !== false) {
    group.prevKeptTabs = tabs.map((t) => t.kept !== false);
    group.kept = false;
    for (const t of tabs) t.kept = false;
    return false;
  }

  const hasValidSnapshot =
    Array.isArray(group.prevKeptTabs) &&
    group.prevKeptTabs.length === tabs.length &&
    group.prevKeptTabs.some(Boolean);
  for (let i = 0; i < tabs.length; i++) {
    tabs[i].kept = hasValidSnapshot ? Boolean(group.prevKeptTabs[i]) : true;
  }
  group.kept = true;
  group.prevKeptTabs = null;
  return true;
};

/**
 * Toggle all tabs matching `exactHost` inside `group`.
 * Clicking an excluded domain inside a skipped group revives only that domain,
 * marks the group kept, and clears `prevKeptTabs`. Excluding the last kept tab
 * marks the group skipped and clears `prevKeptTabs`.
 */
export const toggleDomainInGroup = (group, exactHost) => {
  if (!group) return false;
  const host = typeof exactHost === "string" ? exactHost : "";
  const matching = (group.tabs || []).filter((t) => getExactHost(t) === host);
  if (matching.length === 0) return false;

  const shouldKeep = group.kept === false || matching.every((t) => t.kept === false);
  for (const t of matching) t.kept = shouldKeep;
  finalizeTabToggle(group);
  return true;
};

/** Sites of `group` marked "move and save to Group Rules" (reviewed previews only). */
export const savedHosts = (group) => (group.saveHosts ??= new Set());

/**
 * Cycle a site chip: move, skipped, move and save, move. `canSave` false keeps
 * the chip two-state. A skipped site is revived before it is marked to save.
 */
export const cycleDomainInGroup = (group, exactHost, canSave) => {
  if (savedHosts(group).delete(exactHost)) return;
  const skipped =
    group.kept === false ||
    group.tabs.every((t) => getExactHost(t) !== exactHost || t.kept === false);
  toggleDomainInGroup(group, exactHost);
  if (skipped && canSave) group.saveHosts.add(exactHost);
};

/**
 * Mark every host in `hosts` to save, reviving fully skipped ones. When all are
 * already marked, return them to plain move instead.
 */
export const toggleSaveAll = (group, hosts) => {
  const saved = savedHosts(group);
  if ([...hosts].every((host) => saved.has(host))) {
    saved.clear();
    return;
  }
  for (const host of hosts) {
    const revive = group.tabs.every((t) => getExactHost(t) !== host || t.kept === false);
    if (revive) toggleDomainInGroup(group, host);
    saved.add(host);
  }
};

/**
 * Toggle a single tab by its original index inside `group.tabs`.
 * Uses the same revive/skip invariants as `toggleDomainInGroup`, always clearing
 * `prevKeptTabs` after manual per-tab edits.
 */
export const toggleTabInGroup = (group, tabIdx) => {
  if (!group || !Array.isArray(group.tabs)) return false;
  if (tabIdx < 0 || tabIdx >= group.tabs.length) return false;

  const tab = group.tabs[tabIdx];
  const shouldKeep = group.kept === false || tab.kept === false;
  tab.kept = shouldKeep;
  finalizeTabToggle(group);
  return true;
};

const sameName = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// Title proposals follow their group, so Apply never writes a rule under the old name.
const moveTitlePatches = (state, from, to) => {
  const moving = state.rulePatches.filter((p) => sameName(p.groupName, from));
  if (moving.length === 0) return;
  let target = state.rulePatches.find((p) => !moving.includes(p) && sameName(p.groupName, to));
  target ??= moving[0];
  target.groupName = to;
  for (const patch of moving) {
    if (patch === target) continue;
    const known = new Set(target.titleTerms.map((t) => t.term));
    target.titleTerms.push(...patch.titleTerms.filter((t) => !known.has(t.term)));
    state.rulePatches.splice(state.rulePatches.indexOf(patch), 1);
  }
};

const mergeGroupInto = (target, source) => {
  target.tabs.push(...source.tabs);
  target.kept = target.tabs.some((t) => t.kept !== false);
  target.prevKeptTabs = null;
  for (const host of savedHosts(source)) savedHosts(target).add(host);
};

/**
 * Rename a new group in place. A name matching an existing group (in the plan,
 * or in `existingNames`) moves its tabs into that group; one matching another
 * new group merges the two. Matching ignores case and keeps the target's
 * casing; tab keep flags and save marks travel along. A name matching no group
 * must pass the model bounds (cleanGroupName). Returns null when the name is
 * empty, unusable or unchanged, else `{ kind: "renamed" | "merged" | "moved", group }`.
 */
export const renameNewGroup = (state, group, rawName, existingNames = []) => {
  const name = String(rawName || "").trim();
  const from = group.name;
  if (!name || name === from) return null;
  const inPlan = state.existingGroups.find((g) => sameName(g.name, name));
  const existingName = inPlan?.name ?? existingNames.find((n) => sameName(n, name));
  const others = state.newGroups.filter((g) => g !== group && sameName(g.name, name));
  let target = inPlan ?? (existingName === undefined ? others[0] : undefined);
  let kind = existingName === undefined ? "merged" : "moved";
  // Only a brand-new name is bounded; an existing group may already be longer.
  if (!inPlan && existingName === undefined && others.length === 0 && !cleanGroupName(name)) return null;
  if (!target && existingName !== undefined) {
    target = { name: existingName, kind: GROUP_KIND_EXISTING, kept: true, prevKeptTabs: null, tabs: [] };
    state.existingGroups.push(target);
  }
  if (target) {
    // Every new group of an existing name joins it, so Apply cannot create a case-variant twin.
    for (const source of existingName === undefined ? [group] : [group, ...others]) {
      mergeGroupInto(target, source);
      state.newGroups.splice(state.newGroups.indexOf(source), 1);
    }
  } else {
    group.name = name;
    target = group;
    kind = "renamed";
  }
  moveTitlePatches(state, from, target.name);
  if (existingName !== undefined) moveTitlePatches(state, name, target.name);
  return { kind, group: target };
};

/**
 * Return all currently active kept group buckets in `{ name, tabs }` shape.
 * Used to enable the "Planned groups" re-assign button and pass target buckets
 * into `onAssignToPlanned`.
 */
export const getKeptBuckets = (state) => {
  const out = [];
  for (const group of [...(state?.newGroups || []), ...(state?.existingGroups || [])]) {
    if (!isGroupActive(group)) continue;
    out.push({
      name: group.name,
      tabs: group.tabs.filter((t) => t.kept !== false).map(getTabInfo),
    });
  }
  return out;
};

/**
 * Return all excluded TabInfo items across `newGroups` and `existingGroups`
 * (either individually excluded or inside a skipped group).
 */
export const getExcludedTabs = (state) => {
  const out = [];
  for (const group of [...(state?.newGroups || []), ...(state?.existingGroups || [])]) {
    const groupSkipped = group?.kept === false;
    for (const t of group?.tabs || []) {
      if (groupSkipped || t.kept === false) out.push(getTabInfo(t));
    }
  }
  return out;
};

export const getPendingTabs = (state) => [...getExcludedTabs(state), ...(state?.skipped || [])];

/**
 * Compute counts and display labels for the preview header, footer, and Apply button.
 * Only active `existingGroups` whose name is in `ruleNameSet` (or `rules`) count
 * toward `savedExistingCount`, so live non-rule workspace groups are never counted
 * as saved domains. When `rules` is supplied, hostnames already present in
 * `rule.domains` are excluded and new hostnames are deduplicated case-insensitively.
 */
export const computePlanStats = (
  state,
  { savesNewRules = false, savesExistingDomains = false, reviewsRuleChanges = false, ruleNameSet = null, rules = null } = {}
) => {
  const newGroups = state?.newGroups || [];
  const existingGroups = state?.existingGroups || [];
  const rulePatches = state?.rulePatches || [];
  const skipped = state?.skipped || [];

  const activeNew = newGroups.filter(isGroupActive);
  const activeExisting = existingGroups.filter(isGroupActive);
  const keptNew = activeNew.length;
  const keptExisting = activeExisting.length;
  const keptGroups = keptNew + keptExisting;
  const totalGroups = newGroups.length + existingGroups.length;

  let keptTabs = 0;
  for (const g of [...activeNew, ...activeExisting]) {
    keptTabs += g.tabs.filter((t) => t.kept !== false).length;
  }

  let keptTerms = 0;
  for (const patch of rulePatches) {
    if (patch.kept === false) continue;
    keptTerms += (patch.titleTerms || []).filter((t) => !t.skipped).length;
  }

  const ruleDomainsByName = new Map();
  if (Array.isArray(rules)) {
    for (const r of rules) {
      if (!r?.name) continue;
      const domains = new Set(
        (r.domains || []).map((d) => String(d || "").trim().toLowerCase()).filter(Boolean)
      );
      ruleDomainsByName.set(r.name, domains);
    }
  }

  const validRuleNames =
    ruleNameSet instanceof Set
      ? ruleNameSet
      : Array.isArray(rules)
        ? new Set(rules.map((r) => r?.name).filter(Boolean))
        : null;

  let savedExistingCount = 0;
  if (validRuleNames) {
    for (const group of activeExisting) {
      if (!validRuleNames.has(group.name)) continue;
      const knownDomains = ruleDomainsByName.get(group.name) || new Set();
      const newDomains = new Set();
      for (const t of group.tabs) {
        if (!canSaveHost(t)) continue;
        const host = getExactHost(t).trim().toLowerCase();
        if (!host || knownDomains.has(host)) continue;
        newDomains.add(host);
      }
      savedExistingCount += newDomains.size;
    }
  }

  const excludedCount = getExcludedTabs(state).length;
  const pendingForReassign = skipped.length + excludedCount;

  // [count, long label for the subtitle, compact label for the footer], non-zero only.
  const saves = [
    [savesNewRules ? activeNew.filter((g) => g.tabs.some(canSaveHost)).length : 0, "new rule", "rule"],
    [savesExistingDomains ? savedExistingCount : 0, "site", "site"],
    [keptTerms, "title keyword", "keyword"],
  ].filter(([count]) => count > 0);
  const compactParts = saves.map(([count, , compact]) => plural(count, compact));

  const isEmptyPlan = totalGroups === 0 && rulePatches.length === 0 && skipped.length === 0;

  const footerMeta = isEmptyPlan
    ? "No changes to apply"
    : compactParts.length === 0
      ? "No rules changed"
      : `Saves ${compactParts.join(", ")}`;

  const canApply = keptGroups > 0 || keptTerms > 0;
  let savesClause = "Moves tabs only; no saved rules changed.";
  if (reviewsRuleChanges) {
    savesClause = "Click a site to skip it or save it as a rule.";
  } else if (saves.length > 0) {
    savesClause = `Also saves ${joinList(saves.map(([count, long]) => plural(count, long)))}.`;
  } else if (savesNewRules || savesExistingDomains) {
    savesClause = "No saved rules will change.";
  }
  const unsorted = new Set(state?.unsorted);
  const failedCount = getPendingTabs(state).filter((tab) => unsorted.has(tab)).length;
  const stayCount = pendingForReassign - failedCount;
  const stayClause = stayCount === 1 ? "stays in place" : "stay in place";
  const pendingClause = failedCount
    ? `${stayCount} ${stayClause}, ${failedCount} failed`
    : `${plural(stayCount, "tab")} ${stayClause}`;
  const subtitle = isEmptyPlan
    ? "No eligible tabs needed grouping."
    : `${plural(keptGroups, "group")} kept (${plural(keptTabs, "tab")}), ${pendingClause}. ${savesClause}`;

  return {
    keptNew,
    keptExisting,
    savedExistingCount,
    keptGroups,
    totalGroups,
    keptTabs,
    keptTerms,
    excludedCount,
    pendingForReassign,
    subtitle,
    footerMeta,
    canApply,
  };
};

/**
 * Build the final commit plan from preview state.
 * Excluded tabs and skipped groups flow into `skipped`, while active groups and
 * non-skipped `rulePatches` are cloned into `{ newGroups, assignedToExisting,
 * rulePatches, skipped }`.
 */
export const buildFilteredPlan = (state) => {
  const newGroups = [];
  const assignedToExisting = [];
  const droppedTabs = [];

  for (const g of state?.newGroups || []) {
    if (g.kept === false) {
      for (const t of g.tabs || []) droppedTabs.push(getTabInfo(t));
      continue;
    }
    const keptTabs = [];
    for (const t of g.tabs || []) {
      if (t.kept === false) droppedTabs.push(getTabInfo(t));
      else keptTabs.push(getTabInfo(t));
    }
    if (keptTabs.length > 0) newGroups.push({ name: g.name, tabs: keptTabs });
  }

  for (const g of state?.existingGroups || []) {
    if (g.kept === false) {
      for (const t of g.tabs || []) droppedTabs.push(getTabInfo(t));
      continue;
    }
    for (const t of g.tabs || []) {
      if (t.kept === false) {
        droppedTabs.push(getTabInfo(t));
        continue;
      }
      const entry = { tabInfo: getTabInfo(t), groupName: g.name };
      if (t.similarity !== undefined) entry.similarity = t.similarity;
      assignedToExisting.push(entry);
    }
  }

  const rulePatches = (state?.rulePatches || [])
    .filter((patch) => patch.kept !== false)
    .map((patch) => ({
      ...patch,
      titleTerms: (patch.titleTerms || [])
        .filter((item) => !item.skipped)
        .map((item) => ({ ...item })),
    }))
    .filter((patch) => patch.titleTerms.length > 0);

  return {
    newGroups,
    assignedToExisting,
    rulePatches,
    skipped: [...(state?.skipped || []), ...droppedTabs],
  };
};

/**
 * Apply a re-assign callback result onto `state` in place.
 * Removes every reassigned or newly skipped tab from its original kept or skipped
 * group so no tab ever appears twice, merges assignments according to `mode`
 * ("new", "planned", or "existing"), clears pending `rulePatches`, and returns
 * `{ placed, skipped, hadTitleProposals }`.
 */
export const applyReassignResult = (state, reassigned = {}, mode = undefined) => {
  const effectiveMode =
    mode ||
    reassigned?.mode ||
    (Array.isArray(reassigned?.newGroups) ? GROUP_KIND_NEW : GROUP_KIND_EXISTING);
  const incomingNewGroups = Array.isArray(reassigned?.newGroups) ? reassigned.newGroups : [];
  const incomingAssignments = Array.isArray(reassigned?.assignments) ? reassigned.assignments : [];
  const incomingSkipped = Array.isArray(reassigned?.skipped) ? [...reassigned.skipped] : [];
  const hadTitleProposals = Array.isArray(state.rulePatches) && state.rulePatches.length > 0;

  const reassignedTracker = createTabTracker();
  for (const g of incomingNewGroups) {
    for (const tabInfo of g?.tabs || []) reassignedTracker.add(tabInfo);
  }
  for (const item of incomingAssignments) {
    reassignedTracker.add(item?.tabInfo);
  }
  for (const tabInfo of incomingSkipped) {
    reassignedTracker.add(tabInfo);
  }

  const stripReassigned = (groups) =>
    (groups || [])
      .map((g) => {
        const remaining = (g.tabs || []).filter((t) => !reassignedTracker.has(getTabInfo(t)));
        if (remaining.length === 0) return null;
        g.tabs = remaining;
        if (g.kept !== false && !remaining.some((t) => t.kept !== false)) {
          g.kept = false;
          g.prevKeptTabs = null;
        }
        return g;
      })
      .filter(Boolean);

  state.newGroups = stripReassigned(state.newGroups);
  state.existingGroups = stripReassigned(state.existingGroups);

  const newByLower = new Map();
  for (const g of state.newGroups) {
    if (isGroupActive(g)) newByLower.set(g.name.toLowerCase(), g);
  }
  const existingByLower = new Map();
  for (const g of state.existingGroups) {
    if (effectiveMode !== REASSIGN_MODE_PLANNED || isGroupActive(g)) {
      existingByLower.set(g.name.toLowerCase(), g);
    }
  }

  const placedTracker = createTabTracker();
  let placed = 0;

  for (const g of incomingNewGroups) {
    const name = String(g?.name || "").trim();
    if (!name) {
      for (const tabInfo of g?.tabs || []) incomingSkipped.push(tabInfo);
      continue;
    }
    const entries = [];
    for (const tabInfo of g?.tabs || []) {
      if (placedTracker.has(tabInfo)) continue;
      placedTracker.add(tabInfo);
      entries.push({ tabInfo, kept: true });
      placed++;
    }
    if (entries.length === 0) continue;
    const lower = name.toLowerCase();
    if (newByLower.has(lower)) {
      const target = newByLower.get(lower);
      target.tabs.push(...entries);
      target.kept = true;
      target.prevKeptTabs = null;
    } else {
      const created = { name, kind: GROUP_KIND_NEW, kept: true, prevKeptTabs: null, tabs: entries };
      state.newGroups.push(created);
      newByLower.set(lower, created);
    }
  }

  for (const item of incomingAssignments) {
    const tabInfo = item?.tabInfo;
    if (!tabInfo || placedTracker.has(tabInfo)) continue;
    const name = String(item?.groupName || "").trim();
    const lower = name.toLowerCase();
    if (!name) {
      incomingSkipped.push(tabInfo);
      continue;
    }
    const similarity = item.similarity !== undefined ? item.similarity : 1.0;

    if (effectiveMode === REASSIGN_MODE_PLANNED) {
      if (newByLower.has(lower)) {
        const target = newByLower.get(lower);
        target.tabs.push({ tabInfo, kept: true });
        target.kept = true;
        target.prevKeptTabs = null;
        placedTracker.add(tabInfo);
        placed++;
      } else if (existingByLower.has(lower)) {
        const target = existingByLower.get(lower);
        target.tabs.push({ tabInfo, kept: true, similarity });
        target.kept = true;
        target.prevKeptTabs = null;
        placedTracker.add(tabInfo);
        placed++;
      } else {
        incomingSkipped.push(tabInfo);
      }
      continue;
    }

    if (existingByLower.has(lower)) {
      const target = existingByLower.get(lower);
      target.tabs.push({ tabInfo, kept: true, similarity });
      target.kept = true;
      target.prevKeptTabs = null;
    } else {
      const created = {
        name,
        kind: GROUP_KIND_EXISTING,
        kept: true,
        prevKeptTabs: null,
        tabs: [{ tabInfo, kept: true, similarity }],
      };
      state.existingGroups.push(created);
      existingByLower.set(lower, created);
    }
    placedTracker.add(tabInfo);
    placed++;
  }

  const skippedTracker = createTabTracker();
  const dedupedSkipped = [];
  for (const tabInfo of incomingSkipped) {
    if (!tabInfo || placedTracker.has(tabInfo) || skippedTracker.has(tabInfo)) continue;
    skippedTracker.add(tabInfo);
    dedupedSkipped.push(tabInfo);
  }

  state.skipped = dedupedSkipped;
  state.rulePatches = [];
  return { placed, skipped: dedupedSkipped.length, hadTitleProposals };
};
