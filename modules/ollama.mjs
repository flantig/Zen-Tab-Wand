// Zen Tab Wand — Ollama engine orchestrators.
//
// Talks to a local Ollama daemon (modules/ollama-transport.mjs) to do
// AI-driven Pass 2 sorting: a unified classifier (existing + new groups in
// one call, then a merge pass) and a fresh classifier (ignores rules,
// re-clusters everything; powers Fresh Rebuild / Preview Only).

import { CONFIG, LOG } from "./config.mjs";
import { getOllamaHost, getOllamaModel, isLocalAIAcknowledged } from "./rules.mjs";
import { extractTabSnippets, deduplicatePreferLoaded } from "./page-meta.mjs";
import { showToast } from "./ui-toast.mjs";
import { ollamaGenerateJson } from "./ollama-transport.mjs";
import {
  buildClassifyPrompt,
  buildUnifiedPrompt,
  buildFreshPrompt,
  buildMergePrompt,
  buildTitleTermPrompt,
} from "./ollama-prompts.mjs";
import { findNameCollisionBuckets, resolveNameCollisions } from "./dedupe.mjs";
import { createJsonEntryProgressScanner } from "./ollama-stream.mjs";
import { emitProgress, PROGRESS_PHASE, PROGRESS_STAGE } from "./progress-tracker.mjs";
// Not a cycle - ai.mjs never imports from ollama.mjs.
import { embedBatch } from "./ai.mjs";

const OLLAMA_CLASSIFY_MESSAGE = "Classifying tabs with Ollama...";

const emitOllamaProgress = (onProgress, message = OLLAMA_CLASSIFY_MESSAGE) => {
  emitProgress(onProgress, {
    phase: PROGRESS_PHASE.OLLAMA,
    indeterminate: true,
    message,
  });
};

// Count how many original tabs map to each deduplicated prompt index so
// streamed JSON progress increments by real tab multiplicity.
const buildDedupTabWeights = (origToDeduped, dedupCount) => {
  const weights = new Array(dedupCount).fill(0);
  for (const idx of origToDeduped) {
    if (idx >= 0 && idx < dedupCount) weights[idx] += 1;
  }
  return weights;
};

/**
 * Call `ollamaGenerateJson` with streaming NDJSON progress scanning when an
 * `onProgress` listener is attached. Emits an initial indeterminate event while
 * awaiting Ollama's first token, then emits determinate counts whenever a top-
 * level JSON entry finishes streaming.
 */
const generateJsonWithProgress = ({
  host,
  model,
  prompt,
  signal,
  onProgress,
  stage,
  weights = null,
  total,
  message = OLLAMA_CLASSIFY_MESSAGE,
}) => {
  if (!onProgress) {
    return ollamaGenerateJson(host, model, prompt, signal);
  }
  emitProgress(onProgress, {
    phase: PROGRESS_PHASE.OLLAMA,
    stage,
    indeterminate: true,
    message,
  });
  const scanner = createJsonEntryProgressScanner({ weights, totalWeight: total });
  return ollamaGenerateJson(host, model, prompt, signal, {
    onResponseDelta: (delta) => {
      const { completed, changed } = scanner.feed(delta);
      if (!changed) return;
      emitProgress(onProgress, {
        phase: PROGRESS_PHASE.OLLAMA,
        stage,
        indeterminate: false,
        completed,
        total,
        message,
      });
    },
  });
};

/**
 * Decide whether newly proposed Ollama categories need a consolidation merge
 * pass. Skips when fewer than 2 groups exist or when groups are already
 * compact multi-tab buckets; runs at 6+ groups in Fresh mode (3+ otherwise)
 * or whenever any 1-tab straggler group is present.
 */
export const shouldRunMergePass = (groups, { isFresh = false } = {}) => {
  if (!groups || groups.length < 2) return false;
  const threshold = isFresh ? 6 : 3;
  return groups.length >= threshold || groups.some((g) => (g?.tabs?.length || 0) === 1);
};

/**
 * Run the optional merge pass, existing-target promotion, and name-collision
 * dedupe over newly proposed Ollama groups, honoring `runContext.signal`.
 * Promotes post-merge groups matching `existingTargets` into `promotedExisting`
 * before collision dedupe so they route into existing groups rather than new ones.
 */
const finalizeOllamaNewGroups = async (
  newGroups,
  host,
  model,
  existingTargets,
  runContext = {},
  { isFresh = false } = {},
) => {
  const { signal } = runContext || {};
  let groups = newGroups;
  if (signal?.aborted) return { groups: [], promotedExisting: [], aborted: true };
  if (shouldRunMergePass(groups, { isFresh })) {
    try {
      groups = await mergeNewCategoriesPass(groups, host, model, runContext, existingTargets);
    } catch (e) {
      if (signal?.aborted) return { groups: [], promotedExisting: [], aborted: true };
      console.warn(`${LOG} Ollama merge-pass errored - keeping un-merged groups:`, e);
    }
  }
  if (signal?.aborted) return { groups: [], promotedExisting: [], aborted: true };

  const promotedExisting = [];
  if (existingTargets?.length) {
    const existingByLower = new Map(
      existingTargets.filter((r) => r?.name).map((r) => [r.name.trim().toLowerCase(), r.name]),
    );
    const remaining = [];
    for (const g of groups) {
      const canonical = existingByLower.get(String(g?.name || "").toLowerCase());
      if (canonical) {
        promotedExisting.push({ name: canonical, tabs: g.tabs || [] });
      } else {
        remaining.push(g);
      }
    }
    groups = remaining;
  }

  groups = await resolveOllamaNameCollisions(groups, existingTargets, runContext);
  if (signal?.aborted) return { groups: [], promotedExisting: [], aborted: true };
  return { groups, promotedExisting, aborted: false };
};

// Re-exported so click-handler can import these from here instead of ollama-transport.mjs directly.
export {
  normalizeOllamaHost,
  checkOllamaReady,
  warmupOllama,
  reportOllamaError,
} from "./ollama-transport.mjs";

// Strips meta-prefixes the model sometimes echoes back, e.g. "New Category: Gaming" → "Gaming".
const stripMetaPrefix = (s) => s
  .replace(/^\s*(?:new\s+)?(?:category|label|topic|bucket|group)\s*[:\-–]\s*/i, "")
  .trim();

const TITLE_TERM_LIMIT = 3;
const TITLE_CONTENT_FETCH_LIMIT = 30;
const TITLE_CANDIDATE_LIMIT = 24;
const TITLE_TERM_STOPWORDS = new Set([
  "about", "after", "again", "all", "and", "are", "article", "best", "blog",
  "buy", "can", "com", "comment", "comments", "content", "description",
  "download", "for", "from", "guide", "home", "how", "image", "images",
  "into", "latest", "login", "news", "official", "online", "order", "page",
  "pages", "photo", "photos", "platform", "platforms", "post", "privacy",
  "product", "profile", "read", "reddit", "search", "service", "services",
  "share", "site", "stream", "summary", "support", "the", "this", "tips",
  "today", "topic", "type", "upload", "video", "watch", "website", "with",
  "you", "your",
]);

const titleTokens = (title) => {
  const text = String(title || "").replace(/\s+/g, " ");
  return text.match(/[A-Za-z0-9][A-Za-z0-9'’-]{1,38}/g) || [];
};

const normalizeTitleTerm = (term) =>
  String(term || "").toLocaleLowerCase().replace(/[’]/g, "'").trim();

const isUsefulTitleToken = (token, hostname = "") => {
  const cleaned = String(token || "").replace(/^[^\w]+|[^\w]+$/g, "");
  const norm = normalizeTitleTerm(cleaned);
  if (norm.length < 3) return false;
  if (TITLE_TERM_STOPWORDS.has(norm)) return false;
  if (/^\d+$/.test(norm)) return false;
  if (hostname && normalizeTitleTerm(hostname).split(".").includes(norm)) return false;
  return true;
};

const looksDistinctive = (token) => {
  const text = String(token || "");
  const norm = normalizeTitleTerm(text);
  if (text.length >= 4 && text === text.toLocaleUpperCase() && /[A-Z]/.test(text)) return true;
  if (/^[A-Z][a-z]+(?:[-'][A-Z]?[a-z]+)*$/.test(text)) return true;
  if (norm.length >= 6 && /[a-z]/.test(norm)) return true;
  return false;
};

const allPlanGroups = (plan) => {
  const byName = new Map();
  for (const g of plan?.titleAuditGroups || []) {
    byName.set(g.name, { name: g.name, tabs: [...(g.tabs || [])] });
  }
  for (const g of plan?.newGroups || []) {
    byName.set(g.name, { name: g.name, tabs: [...(g.tabs || [])] });
  }
  for (const a of plan?.assignedToExisting || []) {
    if (!byName.has(a.groupName)) byName.set(a.groupName, { name: a.groupName, tabs: [] });
    byName.get(a.groupName).tabs.push(a.tabInfo);
  }
  return [...byName.values()];
};

const existingTitleTermKeys = (rules) => {
  const out = new Set();
  for (const rule of rules || []) {
    for (const term of rule.titleTerms || []) {
      const key = normalizeTitleTerm(term);
      if (key) out.add(key);
    }
  }
  return out;
};

const addTitleCandidate = (byKey, existingTerms, group, tab, raw, snippet = "") => {
  const term = String(raw || "").replace(/^[^\w]+|[^\w]+$/g, "");
  if (!isUsefulTitleToken(term, tab?.hostname)) return;
  const key = normalizeTitleTerm(term);
  if (existingTerms.has(key)) return;
  if (!byKey.has(key)) {
    byKey.set(key, { term, count: 0, hosts: new Set(), titles: new Set(), urls: new Set(), snippets: new Set(), sourceGroups: new Set() });
  }
  const candidate = byKey.get(key);
  candidate.count++;
  if (tab?.hostname) candidate.hosts.add(tab.hostname);
  if (tab?.title) candidate.titles.add(tab.title);
  if (tab?.url) candidate.urls.add(tab.url);
  if (snippet) candidate.snippets.add(snippet);
  if (group.name) candidate.sourceGroups.add(group.name);
  if (candidate.term === candidate.term.toLocaleLowerCase() && term !== term.toLocaleLowerCase()) {
    candidate.term = term;
  }
};

// Extract local metadata snippets for Ollama prompts and log timing/hit counts.
const readTabSnippets = async (tabs, label, runContext = {}) => {
  const t0 = performance.now();
  const snippets = await extractTabSnippets(tabs, {
    signal: runContext?.signal,
    onProgress: runContext?.onProgress,
  });
  const hit = snippets.filter((s) => s).length;
  console.log(`${LOG} ${label}: read local page metadata for ${hit}/${tabs.length} tab(s) in ${Math.round(performance.now() - t0)}ms`);
  return snippets;
};

const emptyPass2Result = (aborted = false) => ({
  assignedToExisting: [],
  newGroups: [],
  skipped: [],
  ...(aborted ? { aborted: true } : {}),
});

// Dedup identical tabs (same hostname + title) while preferring loaded tabs so
// Tier 1 PageInfo metadata is available whenever a duplicate is awake.
const dedupByHostAndTitle = (tabs, label) => {
  const res = deduplicatePreferLoaded(
    tabs,
    (t) => `${t.hostname || ""}\x00${t.title || ""}`,
  );
  if (res.deduped.length < tabs.length) {
    console.log(`${LOG} ${label}: deduplicated ${tabs.length} tabs -> ${res.deduped.length} unique`);
  }
  return res;
};

const compareAscii = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const compareTabCanonical = (a, b) =>
  compareAscii(String(a?.hostname || "").toLowerCase(), String(b?.hostname || "").toLowerCase()) ||
  compareAscii(String(a?.title || "").toLowerCase(), String(b?.title || "").toLowerCase()) ||
  compareAscii(String(a?.url || "").toLowerCase(), String(b?.url || "").toLowerCase());

/**
 * Deduplicate tabs by hostname+title (preferring loaded tabs for Tier 1
 * metadata) and sort into a deterministic, locale-independent order so
 * prompt indices stay stable across tab-strip shuffles. Returns the sorted
 * unique list and an `origToDeduped` index map aligned to sorted positions.
 */
export const preparePromptTabs = (tabs, label) => {
  const { deduped, origToDeduped } = dedupByHostAndTitle(tabs, label);
  const indexed = deduped.map((tab, oldIdx) => ({ tab, oldIdx }));
  indexed.sort((a, b) => compareTabCanonical(a.tab, b.tab) || (a.oldIdx - b.oldIdx));
  const sortedDeduped = new Array(indexed.length);
  const oldToNew = new Array(indexed.length);
  for (let newIdx = 0; newIdx < indexed.length; newIdx++) {
    sortedDeduped[newIdx] = indexed[newIdx].tab;
    oldToNew[indexed[newIdx].oldIdx] = newIdx;
  }
  return {
    deduped: sortedDeduped,
    origToDeduped: origToDeduped.map((oldIdx) => oldToNew[oldIdx]),
  };
};

const pushExistingAssignment = (assignedToExisting, tabInfo, canonicalName, liveTargetByLower) => {
  const isLiveGroup = Boolean(liveTargetByLower?.get(canonicalName.trim().toLowerCase()));
  if (isLiveGroup && tabInfo?.currentGroup === canonicalName) return;
  assignedToExisting.push({ tabInfo, groupName: canonicalName, similarity: 1.0 });
};

const parseIndexedAssignments = (
  tabs,
  origToDeduped,
  parsed,
  existingByLower = null,
  liveTargetByLower = null,
) => {
  const assignedToExisting = [];
  const newGroupsByKey = new Map();
  const skipped = [];

  for (let i = 0; i < tabs.length; i++) {
    const dedupIdx = origToDeduped[i];
    const value = parsed[dedupIdx] !== undefined ? parsed[dedupIdx] : parsed[String(dedupIdx)];
    const raw = stripMetaPrefix(value == null ? "" : String(value).trim());
    const lower = raw.toLowerCase();

    if (!raw || lower === "skipped" || lower === "none") {
      skipped.push(tabs[i]);
      continue;
    }

    const canonicalExisting = existingByLower?.get(lower);
    if (canonicalExisting) {
      pushExistingAssignment(assignedToExisting, tabs[i], canonicalExisting, liveTargetByLower);
      continue;
    }

    // Group by case-insensitive key so "Gaming" and "gaming" still co-cluster.
    if (!newGroupsByKey.has(lower)) {
      newGroupsByKey.set(lower, { name: raw, tabs: [] });
    }
    newGroupsByKey.get(lower).tabs.push(tabs[i]);
  }

  return { assignedToExisting, newGroups: [...newGroupsByKey.values()], skipped };
};

const fetchContentCandidateSnippets = async (groups, runContext = {}) => {
  if (runContext?.signal?.aborted) return [];
  const candidates = [];
  for (const group of groups) {
    for (const tab of group.tabs || []) {
      const url = tab?.url || "";
      if (!url.startsWith("http://") && !url.startsWith("https://")) continue;
      candidates.push({ group, tab });
    }
  }
  const jobs = deduplicatePreferLoaded(
    candidates,
    (job) => job.tab.url,
    (job) => job.tab,
  ).deduped.slice(0, TITLE_CONTENT_FETCH_LIMIT);

  const snippetProgress = runContext?.onProgress
    ? (ev) => emitProgress(runContext.onProgress, { ...ev, stage: PROGRESS_STAGE.TITLE_LEARNING })
    : undefined;
  const snippets = await extractTabSnippets(jobs.map((job) => job.tab), {
    signal: runContext?.signal,
    onProgress: snippetProgress,
  });
  if (runContext?.signal?.aborted) return [];
  return jobs
    .map(({ group, tab }, i) => ({ group, tab, snippet: snippets[i] }))
    .filter((entry) => entry.snippet);
};

const collectTitleTermCandidates = async (plan, rules, mode, runContext = {}) => {
  const groups = allPlanGroups(plan);
  if (groups.length === 0) return [];

  const existingTerms = existingTitleTermKeys(rules);
  const byKey = new Map();
  for (const group of groups) {
    for (const tab of group.tabs || []) {
      const seenInTab = new Set();
      for (const raw of titleTokens(tab?.title)) {
        const term = raw.replace(/^[^\w]+|[^\w]+$/g, "");
        if (!isUsefulTitleToken(term, tab?.hostname)) continue;
        const key = normalizeTitleTerm(term);
        if (existingTerms.has(key) || seenInTab.has(key)) continue;
        seenInTab.add(key);
        addTitleCandidate(byKey, existingTerms, group, tab, term);
      }
    }
  }

  if (mode === "review-save-complex") {
    const contentEntries = await fetchContentCandidateSnippets(groups, runContext);
    for (const { group, tab, snippet } of contentEntries) {
      const seenInSnippet = new Set();
      for (const raw of titleTokens(snippet)) {
        const term = raw.replace(/^[^\w]+|[^\w]+$/g, "");
        const key = normalizeTitleTerm(term);
        if (existingTerms.has(key) || seenInSnippet.has(key)) continue;
        seenInSnippet.add(key);
        if (!looksDistinctive(term)) continue;
        addTitleCandidate(byKey, existingTerms, group, tab, term, snippet);
      }
    }
  }

  return [...byKey.values()]
    .filter((c) => c.count >= 2 || c.hosts.size >= 2 || (c.snippets.size > 0 && looksDistinctive(c.term)))
    .sort((a, b) =>
      (b.hosts.size - a.hosts.size) ||
      (b.count - a.count) ||
      (a.term.length - b.term.length)
    )
    .slice(0, TITLE_CANDIDATE_LIMIT)
    .map((c) => ({
      term: c.term,
      titles: [...c.titles],
      urls: [...c.urls],
      snippets: [...c.snippets],
      sourceGroups: [...c.sourceGroups],
    }));
};

export const proposeTitleTermPatches = async (plan, rules, host, model, mode = "review-save-simple", runContext = {}) => {
  const { signal, onProgress } = runContext || {};
  if (signal?.aborted) return [];
  const candidates = await collectTitleTermCandidates(plan, rules, mode, runContext);
  if (signal?.aborted || candidates.length === 0) return [];

  const prompt = buildTitleTermPrompt(rules, candidates, mode === "review-save-complex" ? "complex" : "simple");
  const r = await generateJsonWithProgress({
    host,
    model,
    prompt,
    signal,
    onProgress,
    stage: PROGRESS_STAGE.TITLE_LEARNING,
    total: candidates.length,
    message: "Proposing title rules with Ollama...",
  });
  if (r.aborted || signal?.aborted) return [];
  if (!r.ok) {
    console.warn(`${LOG} Ollama title learning failed (${r.errorType}: ${r.error})`);
    return [];
  }
  const parsed = r.parsed;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.warn(`${LOG} Ollama title learning returned non-object JSON`);
    return [];
  }

  const existingRuleNameByLower = new Map(
    (rules || []).filter((r) => r?.name).map((r) => [r.name.toLocaleLowerCase(), r.name])
  );
  const candidateByKey = new Map(candidates.map((c) => [normalizeTitleTerm(c.term), c]));
  const byGroup = new Map();

  for (const [rawTerm, rawValue] of Object.entries(parsed)) {
    const idx = Number.parseInt(rawTerm, 10);
    const candidate = candidateByKey.get(normalizeTitleTerm(rawTerm)) ||
      (Number.isFinite(idx) ? candidates[idx] : null);
    if (!candidate) continue;
    const rawGroupName = rawValue && typeof rawValue === "object"
      ? (rawValue.category || rawValue.groupName || rawValue.label || rawValue.name)
      : rawValue;
    const groupRaw = stripMetaPrefix(String(rawGroupName || "").trim());
    const groupLower = groupRaw.toLocaleLowerCase();
    if (!groupRaw || groupLower === "none" || groupLower === "skipped") continue;

    const groupName = existingRuleNameByLower.get(groupLower) || groupRaw;
    const groupKey = groupName.toLocaleLowerCase();
    if (!byGroup.has(groupKey)) byGroup.set(groupKey, { groupName, titleTerms: [] });
    const item = { term: candidate.term };
    if (!existingRuleNameByLower.has(groupKey)) item.warning = "Creates a title-only rule";
    if (candidate.sourceGroups.length > 1) {
      item.warning = item.warning
        ? `${item.warning}; also appeared in ${candidate.sourceGroups.join(", ")}`
        : `Also appeared in ${candidate.sourceGroups.join(", ")}`;
    }
    byGroup.get(groupKey).titleTerms.push(item);
  }

  return [...byGroup.values()].map((patch) => ({
    groupName: patch.groupName,
    titleTerms: patch.titleTerms.slice(0, TITLE_TERM_LIMIT),
  }));
};

// ─── Classify into existing rules ────────────────────────────────────────────
// Returns Map<tabIndex, groupName | null>. Throws on transport/parse errors — caller must handle.

export const classifyExistingGroupsBatch = async (unmatched, rules, host, model, runContext = {}) => {
  const { signal, onProgress } = runContext || {};
  if (!unmatched?.length || !rules?.length || signal?.aborted) return new Map();
  const snippets = await readTabSnippets(unmatched, "classify", runContext);
  if (signal?.aborted) return new Map();
  const prompt = buildClassifyPrompt(rules, unmatched, snippets);
  const groupNames = rules.map((r) => r?.name).filter(Boolean);

  const r = await generateJsonWithProgress({
    host,
    model,
    prompt,
    signal,
    onProgress,
    stage: PROGRESS_STAGE.CLASSIFY,
    weights: new Array(unmatched.length).fill(1),
    total: unmatched.length,
    message: OLLAMA_CLASSIFY_MESSAGE,
  });
  if (r.aborted || signal?.aborted) return new Map();
  if (!r.ok) {
    throw new Error(`Ollama classify: ${r.error}`);
  }
  const parsed = r.parsed;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Ollama classify: returned non-object JSON");
  }

  console.debug(`${LOG} Ollama raw classification:`, parsed);

  // Case-insensitive match; small models occasionally hallucinate names not in the list - those fall back to null.
  const nameByLower = new Map(groupNames.map((n) => [n.trim().toLowerCase(), n]));
  const rejections = [];
  const out = new Map();
  for (const [key, value] of Object.entries(parsed)) {
    const idx = Number.parseInt(key, 10);
    if (!Number.isFinite(idx) || idx < 0 || idx >= unmatched.length) continue;
    const v = stripMetaPrefix(String(value || "").trim());
    const lower = v.toLowerCase();
    if (!v || lower === "none" || lower === "skipped") { out.set(idx, null); continue; }
    const canonical = nameByLower.get(lower);
    if (canonical) {
      out.set(idx, canonical);
    } else {
      rejections.push(`${unmatched[idx]?.hostname || `tab${idx}`} -> "${v}"`);
      out.set(idx, null);
    }
  }
  if (rejections.length > 0) {
    console.warn(`${LOG} Ollama returned ${rejections.length} category name(s) not in rules — treated as no match: ${rejections.join(", ")}`);
  }
  for (let i = 0; i < unmatched.length; i++) if (!out.has(i)) out.set(i, null);
  return out;
};

// --- Fresh classification (internal shared driver) --------------------------
// Used both by Fresh Rebuild and as unifiedClassifyOllama's zero-targets fallback.

const freshClassifyOllama = async (allTabs, host, model, runContext = {}) => {
  const { signal, onProgress } = runContext || {};
  if (!allTabs?.length) return emptyPass2Result();
  if (signal?.aborted) return emptyPass2Result(true);

  const { deduped, origToDeduped } = preparePromptTabs(allTabs, "Ollama fresh");

  const snippets = await readTabSnippets(deduped, "Ollama fresh", runContext);
  if (signal?.aborted) return emptyPass2Result(true);

  const prompt = buildFreshPrompt(deduped, snippets);
  const r = await generateJsonWithProgress({
    host,
    model,
    prompt,
    signal,
    onProgress,
    stage: PROGRESS_STAGE.CLASSIFY,
    weights: buildDedupTabWeights(origToDeduped, deduped.length),
    total: allTabs.length,
    message: OLLAMA_CLASSIFY_MESSAGE,
  });
  if (r.aborted || signal?.aborted) return emptyPass2Result(true);
  if (!r.ok) throw new Error(`Ollama fresh: ${r.error}`);
  const parsed = r.parsed;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Ollama fresh: returned non-object JSON");
  }

  console.debug(`${LOG} Ollama fresh classification:`, parsed);

  const { newGroups, skipped } = parseIndexedAssignments(allTabs, origToDeduped, parsed);

  // Merge pass and name-collision dedupe; no existingTargets since Fresh ignores rules.
  const finalized = await finalizeOllamaNewGroups(
    newGroups,
    host,
    model,
    undefined,
    runContext,
    { isFresh: true },
  );
  if (finalized.aborted) return emptyPass2Result(true);
  return { assignedToExisting: [], newGroups: finalized.groups, skipped };
};

// --- Unified classification -------------------------------------------------
// Single call: each tab gets an existing group, a new one, or "skipped". Followed by a merge pass.

export const unifiedClassifyOllama = async (unmatched, existingTargets, host, model, runContext = {}) => {
  const { signal, onProgress } = runContext || {};
  if (!unmatched?.length) return emptyPass2Result();
  if (signal?.aborted) return emptyPass2Result(true);

  const validTargets = (existingTargets || []).filter((r) => r?.name);
  // No existing targets -> fall back to fresh classification with caller-supplied host/model.
  if (validTargets.length === 0) {
    return freshClassifyOllama(unmatched, host, model, runContext);
  }

  const { deduped, origToDeduped } = preparePromptTabs(unmatched, "Ollama");

  // Read local page metadata (zero network requests); missing entries fall back to "".
  const snippets = await readTabSnippets(deduped, "Ollama", runContext);
  if (signal?.aborted) return emptyPass2Result(true);
  console.groupCollapsed(`${LOG} Ollama snippet detail (collapse)`);
  console.log(
    `${LOG} Ollama snippet detail:\n` +
    deduped.map((t, i) => `  ${t.hostname || "(no host)"} -> ${snippets[i] ? `"${snippets[i].slice(0, 80)}${snippets[i].length > 80 ? "..." : ""}"` : "(no snippet)"}`).join("\n")
  );
  console.groupEnd();

  const prompt = buildUnifiedPrompt(validTargets, deduped, snippets);
  const r = await generateJsonWithProgress({
    host,
    model,
    prompt,
    signal,
    onProgress,
    stage: PROGRESS_STAGE.CLASSIFY,
    weights: buildDedupTabWeights(origToDeduped, deduped.length),
    total: unmatched.length,
    message: OLLAMA_CLASSIFY_MESSAGE,
  });
  if (r.aborted || signal?.aborted) return emptyPass2Result(true);
  if (!r.ok) throw new Error(`Ollama unified: ${r.error}`);
  const parsed = r.parsed;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Ollama unified: returned non-object JSON");
  }

  console.debug(`${LOG} Ollama unified classification:`, parsed);

  const existingByLower = new Map(validTargets.map((t) => [t.name.trim().toLowerCase(), t.name]));
  const liveTargetByLower = new Map(
    validTargets
      .filter((t) => t.isLiveGroup === true)
      .map((t) => [t.name.trim().toLowerCase(), true]),
  );

  const { assignedToExisting, newGroups, skipped } = parseIndexedAssignments(
    unmatched,
    origToDeduped,
    parsed,
    existingByLower,
    liveTargetByLower,
  );

  // Merge pass, existing-target promotion, and name-collision dedupe.
  const finalized = await finalizeOllamaNewGroups(
    newGroups,
    host,
    model,
    validTargets,
    runContext,
    { isFresh: false },
  );
  if (finalized.aborted) return emptyPass2Result(true);

  for (const promoted of finalized.promotedExisting) {
    for (const tabInfo of promoted.tabs) {
      pushExistingAssignment(assignedToExisting, tabInfo, promoted.name, liveTargetByLower);
    }
  }

  return { assignedToExisting, newGroups: finalized.groups, skipped };
};

// ─── 3rd-phase name-based dedupe ─────────────────────────────────────────────
// Catches near-identical names the merge pass missed (e.g. "Content Unavailable"
// vs "Content Unavailability"). Bucketing lives in modules/dedupe.mjs, shared
// with TIDY_FUSION/Fresh; unlike those, this engine has no embeddings on hand,
// so it makes a one-time, consent-gated embedding call only when a collision
// is actually detected.
const resolveOllamaNameCollisions = async (newGroups, rules, runContext = {}) => {
  const { signal, onProgress } = runContext || {};
  if (signal?.aborted || !newGroups || newGroups.length < 2) return newGroups || [];

  const buckets = findNameCollisionBuckets(newGroups);
  if (!buckets.some((b) => b.length > 1)) return newGroups; // nothing collides — skip all embedding cost

  const existingNames = (rules || []).map((r) => r?.name).filter(Boolean);

  // Consent gate: never silently load the Local engine's ML model without the
  // user having acknowledged its resource-cost warning. No consent means no
  // centroid was attempted (not a failure), so this merges on name match alone
  // rather than falling back to decideCollisionAction's "disambiguate" default.
  if (!isLocalAIAcknowledged()) {
    console.log(`${LOG} Ollama: name collision detected but Local AI engine not acknowledged — merging on name match alone (no embeddings attempted)`);
    return resolveNameCollisions(newGroups, {
      getCentroid: () => null,
      threshold: CONFIG.NAME_COLLISION_MERGE_THRESHOLD,
      existingNames,
      noCentroidAction: "merge",
    });
  }

  // Only colliding groups need embeddings (singletons can't collide). Each
  // tab's title is capped to ~80 chars before joining — long titles could
  // otherwise exceed embed()'s MAX_EMBED_INPUT_CHARS and silently truncate,
  // biasing the embedding toward just the first few tabs.
  const collidingGroups = buckets.filter((b) => b.length > 1).flat();
  const repTexts = collidingGroups.map((g) =>
    (g.tabs || []).slice(0, 8)
      .map((t) => (t?.title && t?.hostname ? `${t.title} (${t.hostname})` : (t?.title || t?.hostname || "")))
      .filter(Boolean)
      .map((s) => s.slice(0, 80))
      .join(" | ")
  );

  const centroidByGroup = new Map();
  try {
    // Keep Ollama collision dedupe indeterminate instead of surfacing local
    // tab-count ratios like "Classifying 2 tabs (100%)" during an Ollama run.
    const dedupeProgress = onProgress
      ? (ev) => {
          if (ev?.phase === PROGRESS_PHASE.MODEL_LOAD) {
            emitProgress(onProgress, ev);
            return;
          }
          emitOllamaProgress(onProgress, "Checking duplicate group names...");
        }
      : undefined;
    const embeddings = await embedBatch(repTexts, { signal, onProgress: dedupeProgress });
    if (signal?.aborted) return newGroups;
    collidingGroups.forEach((g, i) => {
      if (embeddings[i]) centroidByGroup.set(g, embeddings[i]);
    });
  } catch (e) {
    if (signal?.aborted) return newGroups;
    // embedBatch already swallows per-tab failures and returns null; this is
    // defense-in-depth - an empty centroidByGroup falls back to "disambiguate" (the safe default).
    console.warn(`${LOG} Ollama: embedding attempt for name-collision dedupe failed - disambiguating without embeddings:`, e);
  }

  return resolveNameCollisions(newGroups, {
    getCentroid: (g) => centroidByGroup.get(g) || null,
    threshold: CONFIG.NAME_COLLISION_MERGE_THRESHOLD,
    existingNames,
  });
};

// ─── Merge pass ──────────────────────────────────────────────────────────────
// Flat { "Original Name": "Target Name" } schema - nested arrays-of-objects
// consistently produced bad JSON from the model. Falls back to input newGroups on any error.

const mergeNewCategoriesPass = async (newGroups, host, model, runContext = {}, existingTargets = []) => {
  const { signal, onProgress } = runContext || {};
  if (signal?.aborted || !newGroups || newGroups.length < 2) return newGroups;
  const prompt = buildMergePrompt(newGroups, existingTargets);
  const t0 = performance.now();

  const r = await generateJsonWithProgress({
    host,
    model,
    prompt,
    signal,
    onProgress,
    stage: PROGRESS_STAGE.MERGE,
    total: newGroups.length,
    message: "Merging similar categories with Ollama...",
  });
  if (r.aborted || signal?.aborted) return newGroups;
  if (!r.ok) {
    console.warn(`${LOG} Ollama merge-pass failed (${r.errorType}: ${r.error}), keeping original groups`);
    return newGroups;
  }
  const parsed = r.parsed;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.warn(`${LOG} Ollama merge-pass returned non-object, keeping original groups (got ${Array.isArray(parsed) ? "array" : typeof parsed})`);
    return newGroups;
  }

  console.log(`${LOG} Ollama merge-pass took ${Math.round(performance.now() - t0)}ms`);
  console.debug(`${LOG} Ollama merge-pass raw response:`, parsed);

  const origByLower = new Map(newGroups.map((g) => [g.name.toLowerCase(), g]));
  const consumed = new Set();
  const byTarget = new Map();

  for (const [origName, targetRaw] of Object.entries(parsed)) {
    const origKey = String(origName || "").trim().toLowerCase();
    const targetName = stripMetaPrefix(String(targetRaw || "").trim());
    const targetLower = targetName.toLowerCase();
    if (!origKey || !targetName || targetLower === "skipped" || targetLower === "none") continue;
    const src = origByLower.get(origKey);
    if (!src || consumed.has(origKey)) continue;
    consumed.add(origKey);

    if (!byTarget.has(targetLower)) {
      byTarget.set(targetLower, { name: targetName, tabs: [] });
    }
    byTarget.get(targetLower).tabs.push(...src.tabs);
  }

  const merged = [...byTarget.values()];

  // Defensive: any category the model omitted from the merge plan is kept as-is.
  for (const g of newGroups) {
    if (!consumed.has(g.name.toLowerCase())) {
      console.log(`${LOG} Ollama merge-pass omitted "${g.name}" - keeping unchanged`);
      merged.push(g);
    }
  }
  return merged;
};

// ─── Pass 2 drivers (public API for click-handler) ───────────────────────────

const runOllamaPass = async (tabs, runContext, label, toastPrefix, runFn) => {
  const { signal } = runContext || {};
  if (!tabs?.length) return emptyPass2Result();
  if (signal?.aborted) return emptyPass2Result(true);

  const host = getOllamaHost();
  const model = getOllamaModel();
  try {
    const result = await runFn(host, model);
    if (result?.aborted || signal?.aborted) return emptyPass2Result(true);
    return result;
  } catch (e) {
    if (signal?.aborted) return emptyPass2Result(true);
    console.error(`${LOG} ${label} failed:`, e);
    showToast(`${toastPrefix}: ${e.message || e}`);
    return { ...emptyPass2Result(), skipped: tabs, failed: e.message || String(e) };
  }
};

/**
 * Same return shape as runPass2 in ai.mjs so applyPass2() can consume it unchanged.
 * @returns Promise<{ assignedToExisting, newGroups, skipped, failed? }>
 */
export const runPass2Ollama = (unmatched, rules, runContext = {}) =>
  runOllamaPass(
    unmatched,
    runContext,
    "Ollama unified classification",
    "Ollama classification failed",
    (host, model) => unifiedClassifyOllama(unmatched, rules, host, model, runContext),
  );

/**
 * "Fresh Rebuild" mode - considers ALL eligible tabs and re-groups from
 * scratch, ignoring existing rules. `assignedToExisting` is always empty.
 * @returns Promise<{ assignedToExisting, newGroups, skipped, aborted?, failed? }>
 */
export const runPass2OllamaFresh = (allTabs, runContext = {}) =>
  runOllamaPass(
    allTabs,
    runContext,
    "Ollama fresh classification",
    "Ollama fresh classification failed",
    (host, model) => freshClassifyOllama(allTabs, host, model, runContext),
  );
