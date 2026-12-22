// Zen Tab Wand — pure, zero-I/O rule-order scoring and sorting helpers.
// Zero Firefox/DOM globals so every export is directly import()-able and
// testable under plain Node (same pattern as modules/dedupe.mjs).

import { MATCH_MODE } from "./config.mjs";

// Match a hostname against a single rule-domain pattern.
//   "host.com"    matches the bare host AND any subdomain
//   "*.host.com"  matches subdomains only (NOT the bare host)
export const matchesDomain = (hostname, pattern) => {
  if (!hostname || !pattern) return false;
  if (pattern.startsWith("*.")) {
    const base = pattern.slice(2);
    return hostname.endsWith("." + base);
  }
  return hostname === pattern || hostname.endsWith("." + pattern);
};

export const matchesTitle = (title, term) => {
  if (!title || !term) return false;
  return title.toLocaleLowerCase().includes(term.toLocaleLowerCase());
};

// No matchOrder -> default order (domains then titleTerms), for legacy rules.
// Otherwise follows matchOrder, then appends any domains/titleTerms not listed
// in it (e.g. added by AI rule-growing, which doesn't know matchOrder exists).
export const getOrderedMatches = (rule) => {
  const domains = Array.isArray(rule?.domains) ? rule.domains : [];
  const titleTerms = Array.isArray(rule?.titleTerms) ? rule.titleTerms : [];
  const order = Array.isArray(rule?.matchOrder) ? rule.matchOrder : null;
  if (!order) {
    return [
      ...domains.map((value) => ({ type: "domain", value })),
      ...titleTerms.map((value) => ({ type: "title", value })),
    ];
  }
  // Pools are mutable so a duplicate value is consumed one occurrence at a
  // time, not matched by every occurrence of the same matchOrder entry.
  const domainPool = [...domains];
  const titlePool = [...titleTerms];
  const consumeFrom = (pool, value) => {
    const idx = pool.indexOf(value);
    if (idx === -1) return false;
    pool.splice(idx, 1);
    return true;
  };
  const result = [];
  for (const entry of order) {
    if (!entry || (entry.type !== "domain" && entry.type !== "title")) continue;
    const pool = entry.type === "domain" ? domainPool : titlePool;
    if (consumeFrom(pool, entry.value)) {
      result.push({ type: entry.type, value: entry.value });
    }
    // else: stale entry referencing a value no longer present — dropped.
  }
  for (const value of domainPool) result.push({ type: "domain", value });
  for (const value of titlePool) result.push({ type: "title", value });
  return result;
};

export const isPillActiveForMode = (pillType, matchMode = MATCH_MODE.URL_THEN_TITLE) => {
  if (matchMode === MATCH_MODE.URL_ONLY) return pillType === "domain";
  if (matchMode === MATCH_MODE.TITLE_ONLY) return pillType === "title";
  return pillType === "domain" || pillType === "title";
};

export const pillMatchesTab = (pill, tabInfo) => {
  if (!pill || !tabInfo) return false;
  if (pill.type === "domain") return matchesDomain(tabInfo.hostname, pill.value);
  if (pill.type === "title") return matchesTitle(tabInfo.title, pill.value);
  return false;
};

// First active matching pill index wins (0 .. orderedPills.length - 1), or
// Infinity when nothing matches. In dual-source modes ("url-then-title" and
// "title-then-url"), pill position wins over source type so interleaving `@`
// and `T` pills via drag-and-drop works as visually shown.
export const scoreTabForPills = (tabInfo, orderedPills, matchMode = MATCH_MODE.URL_THEN_TITLE) => {
  if (!tabInfo || !Array.isArray(orderedPills)) return Infinity;
  for (let i = 0; i < orderedPills.length; i++) {
    const pill = orderedPills[i];
    if (!pill || !isPillActiveForMode(pill.type, matchMode)) continue;
    if (pillMatchesTab(pill, tabInfo)) return i;
  }
  return Infinity;
};

export const scoreTabForRule = (tabInfo, rule, matchMode = MATCH_MODE.URL_THEN_TITLE) =>
  scoreTabForPills(tabInfo, getOrderedMatches(rule), matchMode);

// Avoid `a.rank - b.rank` because `Infinity - Infinity` is NaN and corrupts
// ordering when multiple unmatched items sit at the tail.
const compareRankThenIndex = (a, b) => {
  if (a.rank !== b.rank) return a.rank < b.rank ? -1 : 1;
  return a.idx - b.idx;
};

/**
 * Stable sort of tab items against one rule (or array of same-named rules).
 * `getTabInfo(item)` may return a single `{ hostname, title }` object or an
 * array of `{ hostname, title }` objects (for split-view wrappers, scored by min).
 */
export const sortTabsForRule = (
  items,
  ruleOrRules,
  { matchMode = MATCH_MODE.URL_THEN_TITLE, getTabInfo = (x) => x } = {},
) => {
  if (!Array.isArray(items)) return [];
  if (items.length < 2) return [...items];
  const pills = Array.isArray(ruleOrRules)
    ? ruleOrRules.flatMap((r) => getOrderedMatches(r))
    : getOrderedMatches(ruleOrRules);
  return items
    .map((item, idx) => {
      const info = getTabInfo(item);
      const rank = Array.isArray(info)
        ? info.reduce((best, t) => Math.min(best, scoreTabForPills(t, pills, matchMode)), Infinity)
        : scoreTabForPills(info, pills, matchMode);
      return { item, idx, rank };
    })
    .sort(compareRankThenIndex)
    .map(({ item }) => item);
};

/**
 * Partition groups into rule-matched groups (sorted by first matching row in
 * `rules[]`, ties preserving relative order) and non-rule groups (preserving
 * relative order), plus `orderedAll = [...orderedRuleGroups, ...nonRuleGroups]`.
 */
export const partitionGroupsForRules = (
  groups,
  rules,
  { getLabel = (g) => g?.label ?? "" } = {},
) => {
  const ruleIndexByName = new Map();
  for (let i = 0; i < (rules || []).length; i++) {
    const name = rules[i]?.name;
    if (typeof name === "string" && name.length > 0 && !ruleIndexByName.has(name)) {
      ruleIndexByName.set(name, i);
    }
  }
  const matched = [];
  const nonRuleGroups = [];
  (groups || []).forEach((group, idx) => {
    const label = getLabel(group);
    if (typeof label === "string" && ruleIndexByName.has(label)) {
      matched.push({ group, idx, rank: ruleIndexByName.get(label) });
    } else {
      nonRuleGroups.push(group);
    }
  });
  matched.sort(compareRankThenIndex);
  const orderedRuleGroups = matched.map(({ group }) => group);
  return {
    orderedRuleGroups,
    nonRuleGroups,
    orderedAll: [...orderedRuleGroups, ...nonRuleGroups],
  };
};

export const sortGroupsForRules = (groups, rules, opts) =>
  partitionGroupsForRules(groups, rules, opts).orderedAll;
