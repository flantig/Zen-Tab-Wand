// Zen Tab Wand — Ollama engine orchestrators.
//
// Talks to a local Ollama daemon (modules/ollama-transport.mjs) to do
// AI-driven Pass 2 sorting: a unified classifier (existing + new groups in
// one call, then a merge pass) and a fresh classifier (ignores rules,
// re-clusters everything; powers Fresh Rebuild / Preview Only).

import { CONFIG, LOG } from "./config.mjs";
import {
  getOllamaBatchSize,
  getOllamaSharedNamesLimit,
  getOllamaCustomGroupNames,
  getOllamaHost,
  getOllamaModel,
  isLocalAIAcknowledged,
  isOllamaCustomActive,
} from "./rules.mjs";
import { CUSTOM_GROUP_NAMES } from "./ai-engine-fields.mjs";
import { extractTabSnippets, deduplicatePreferLoaded } from "./page-meta.mjs";
import { showToast } from "./ui-toast.mjs";
import { checkOllamaThinking, describeThinkingRequirement, ollamaGenerateJson } from "./ollama-transport.mjs";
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
import { embedBatch, emptyPlan } from "./ai.mjs";
import { brainstormSampling, classifyBrainstormChunk, reconcileBrainstorm } from "./ollama-brainstorm.mjs";
import { cleanGroupName } from "./preview-plan.mjs";

const OLLAMA_CLASSIFY_MESSAGE = "Sorting tabs with Ollama...";
// Brainstorm shares group names across batches only above this many tabs.
const BRAINSTORM_SHARED_NAMES_OVER = 250;

const usesCustomSharedNames = () =>
  isOllamaCustomActive() && getOllamaCustomGroupNames() === CUSTOM_GROUP_NAMES.SHARED;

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
  think,
  sampling,
}) => {
  // Every Thinking request leaves temperature to the model.
  const options = { think, sampling: sampling ?? brainstormSampling(think) };
  if (!onProgress) {
    return ollamaGenerateJson(host, model, prompt, signal, options);
  }
  emitProgress(onProgress, {
    phase: PROGRESS_PHASE.OLLAMA,
    stage,
    indeterminate: true,
    message,
  });
  const scanner = createJsonEntryProgressScanner({ weights, totalWeight: total });
  return ollamaGenerateJson(host, model, prompt, signal, {
    ...options,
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

/** One classification request with Custom's Thinking value and per-tab progress. */
const generateClassification = (prompt, host, model, runContext, weights, total) =>
  generateJsonWithProgress({
    host,
    model,
    prompt,
    signal: runContext?.signal,
    onProgress: runContext?.onProgress,
    think: runContext?.thinking?.think,
    stage: PROGRESS_STAGE.CLASSIFY,
    weights,
    total,
  });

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
      if (runContext.thinking?.think) throw e;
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

const emptyPass2Result = (aborted = false) => emptyPlan(aborted ? { aborted: true } : {});

// Tabs the model never answered for: listed in `skipped` (stays pending) and
// here, so Auto-Tidy leaves them where they are. Omitted when empty.
const unsortedField = (unsorted) => (unsorted.length ? { unsorted } : {});

// ─── Sequential batching ─────────────────────────────────────────────────────
// Inputs larger than the Ollama batch size run one request chain at a time;
// progress is scoped to the whole input and any failure or abort discards the
// partial results of earlier batches.

// Rewrite a batch's Ollama progress events to cover the full input: classify
// counts are offset into the whole run, a non-final batch's merge stage stays
// indeterminate (the tail band is reserved for the last merge), and the
// default classify message names the batch.
const scopeBatchProgress = (onProgress, { offset, total, batchNo, batchCount }) => {
  if (!onProgress) return undefined;
  const isLast = batchNo === batchCount;
  const label = `Sorting tabs with Ollama (batch ${batchNo} of ${batchCount})...`;
  return (ev) => {
    if (ev?.phase !== PROGRESS_PHASE.OLLAMA) return onProgress(ev);
    if (ev.stage === PROGRESS_STAGE.MERGE) {
      if (isLast) return onProgress(ev);
      return onProgress({ phase: ev.phase, stage: PROGRESS_STAGE.CLASSIFY, indeterminate: true, message: label });
    }
    const message = ev.message === OLLAMA_CLASSIFY_MESSAGE ? label : ev.message;
    if (ev.indeterminate || ev.stage !== PROGRESS_STAGE.CLASSIFY) return onProgress({ ...ev, message });
    return onProgress({ ...ev, completed: offset + ev.completed, total, message });
  };
};

/**
 * Run `runChunk(chunk, chunkContext, offset)` over consecutive slices of
 * `items` sized by the Ollama batch size pref (read once here), strictly one
 * at a time. Inputs within the limit take a single unscoped call. Returns the
 * per-batch results in order, or null as soon as the signal aborts or a batch
 * reports `aborted`; a throwing batch propagates so callers drop all partials.
 * With `namesOf(result)`, each later batch gets the group names chosen so far
 * (cleaned, first seen, capped by the shared names limit pref) as `chunkContext.sharedNames`.
 */
const runInOllamaBatches = async (items, runContext, runChunk, { maxSize = Infinity, namesOf } = {}) => {
  const { signal, onProgress } = runContext || {};
  const size = Math.min(getOllamaBatchSize(), maxSize);
  if (items.length <= size) {
    const only = await runChunk(items, runContext, 0);
    return signal?.aborted || only?.aborted ? null : [only];
  }
  const batchCount = Math.ceil(items.length / size);
  const results = [];
  const used = new Map();
  const namesLimit = namesOf && getOllamaSharedNamesLimit();
  for (let offset = 0, batchNo = 1; offset < items.length; offset += size, batchNo++) {
    if (signal?.aborted) return null;
    const chunkContext = {
      ...runContext,
      onProgress: scopeBatchProgress(onProgress, { offset, total: items.length, batchNo, batchCount }),
      ...(namesOf && { sharedNames: [...used.values()].slice(0, namesLimit) }),
    };
    const result = await runChunk(items.slice(offset, offset + size), chunkContext, offset);
    if (signal?.aborted || result?.aborted) return null;
    results.push(result);
    for (const name of (namesOf?.(result) ?? []).map(cleanGroupName).filter(Boolean)) {
      used.set(name.toLowerCase(), name);
    }
  }
  return results;
};

// Combine per-batch Pass 2 plans: assignments and skipped tabs keep input
// order; new groups sharing a trimmed, case-insensitive name coalesce in
// first-seen order (same key parseIndexedAssignments uses within a batch).
const combinePass2Results = (results) => {
  if (results.length === 1) return results[0];
  const byName = new Map();
  for (const g of results.flatMap((r) => r.newGroups)) {
    const key = String(g?.name || "").trim().toLowerCase();
    const hit = byName.get(key);
    if (hit) hit.tabs = hit.tabs.concat(g.tabs || []);
    else byName.set(key, { ...g, tabs: [...(g.tabs || [])] });
  }
  return {
    assignedToExisting: results.flatMap((r) => r.assignedToExisting),
    newGroups: [...byName.values()],
    skipped: results.flatMap((r) => r.skipped),
    ...unsortedField(results.flatMap((r) => r.unsorted ?? [])),
  };
};

// Shared Pass 2 entry: guards, sequential batches, and one combined plan.
const runBatchedPass2 = async (tabs, runContext, runChunk, targets = []) => {
  if (!tabs?.length) return emptyPass2Result();
  if (runContext?.signal?.aborted) return emptyPass2Result(true);
  const shared = usesCustomSharedNames();
  const results = await runInOllamaBatches(tabs, runContext, runChunk, {
    namesOf: shared ? (result) => result.newGroups.map(({ name }) => name) : undefined,
  });
  if (!results) return emptyPass2Result(true);
  const combined = combinePass2Results(results);
  const thinking = runContext?.thinking;
  if (!thinking?.finalThink || results.length < 2 || !combined.newGroups.length) return combined;

  const reconciled = await reconcileBrainstorm(
    results.map(({ newGroups }) => ({ proposals: newGroups, skipped: [] })),
    targets.filter((rule) => !rule.isLiveGroup),
    (prompt, total) => generateMapping(
      { ...thinking, think: thinking.finalThink }, prompt, runContext, PROGRESS_STAGE.MERGE, total,
    ),
    { keepOnError: true, signal: runContext.signal, shared },
  );
  if (reconciled.aborted) return emptyPass2Result(true);
  return {
    ...combined,
    assignedToExisting: [
      ...combined.assignedToExisting,
      ...reconciled.assignedToExisting.map((entry) => ({ ...entry, similarity: 1.0 })),
    ],
    newGroups: reconciled.newGroups,
    ...(reconciled.mergeFailed && { mergeFailed: true }),
  };
};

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
  const unsorted = [];

  for (let i = 0; i < tabs.length; i++) {
    const dedupIdx = origToDeduped[i];
    const value = parsed[dedupIdx] !== undefined ? parsed[dedupIdx] : parsed[String(dedupIdx)];
    const raw = stripMetaPrefix(value == null ? "" : String(value).trim());
    const lower = raw.toLowerCase();

    if (lower === "skipped" || lower === "none") {
      skipped.push(tabs[i]);
      continue;
    }

    const canonicalExisting = existingByLower?.get(lower);
    if (canonicalExisting) {
      pushExistingAssignment(assignedToExisting, tabs[i], canonicalExisting, liveTargetByLower);
      continue;
    }

    // No answer, or a name too long or unprintable to use as a group.
    if (!cleanGroupName(raw)) {
      skipped.push(tabs[i]);
      unsorted.push(tabs[i]);
      continue;
    }

    // Group by case-insensitive key so "Gaming" and "gaming" still co-cluster.
    if (!newGroupsByKey.has(lower)) {
      newGroupsByKey.set(lower, { name: raw, tabs: [] });
    }
    newGroupsByKey.get(lower).tabs.push(tabs[i]);
  }

  return { assignedToExisting, newGroups: [...newGroupsByKey.values()], skipped, unsorted };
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
    think: runContext?.thinking?.think,
    stage: PROGRESS_STAGE.TITLE_LEARNING,
    total: candidates.length,
    message: "Suggesting title keywords with Ollama...",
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
    const groupName = existingRuleNameByLower.get(groupRaw.toLocaleLowerCase()) || cleanGroupName(groupRaw);
    if (!groupName) continue;

    const groupKey = groupName.toLocaleLowerCase();
    if (!byGroup.has(groupKey)) byGroup.set(groupKey, { groupName, titleTerms: [] });
    const item = { term: candidate.term };
    if (!existingRuleNameByLower.has(groupKey)) item.warning = "Creates a rule with title keywords only";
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

const classifyExistingChunk = async (unmatched, rules, host, model, runContext = {}) => {
  const { signal, onProgress } = runContext || {};
  if (!unmatched?.length || !rules?.length || signal?.aborted) return new Map();
  const snippets = await readTabSnippets(unmatched, "classify", runContext);
  if (signal?.aborted) return new Map();
  const prompt = buildClassifyPrompt(rules, unmatched, snippets, runContext.sharedNames);
  const groupNames = rules.map((r) => r?.name).filter(Boolean);

  const r = await generateClassification(prompt, host, model, runContext, new Array(unmatched.length).fill(1), unmatched.length);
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

/**
 * Classify `unmatched` into `rules` in sequential batches of the configured
 * size. Returns Map<originalIndex, groupName | null>; an empty Map on abort.
 * Throws on any batch failure so no partial assignments escape.
 */
export const classifyExistingGroupsBatch = async (unmatched, rules, host, model, runContext = {}) => {
  if (!unmatched?.length || !rules?.length || runContext?.signal?.aborted) return new Map();
  const maps = await runInOllamaBatches(unmatched, runContext, async (chunk, ctx, offset) => {
    const local = await classifyExistingChunk(chunk, rules, host, model, ctx);
    return new Map([...local].map(([i, name]) => [i + offset, name]));
  }, { namesOf: usesCustomSharedNames() ? (map) => [...map.values()] : undefined });
  return new Map((maps || []).flatMap((m) => [...m]));
};

/**
 * Parse the final Thinking answer as an assignment object. Aborts return
 * null so callers avoid showing or applying any partial workspace plan.
 */
const generateMapping = async (thinking, prompt, context, stage, total, weights = null) => {
  const { signal, onProgress } = context;
  const result = await generateJsonWithProgress({
    ...thinking, prompt, signal, stage, total, weights, onProgress,
    message: stage === PROGRESS_STAGE.CLASSIFY
      ? OLLAMA_CLASSIFY_MESSAGE
      : "Combining similar groups with Ollama...",
  });
  if (signal?.aborted || result.aborted) return null;
  if (!result.ok) {
    // `noReply` marks an unreachable daemon or HTTP error for Brainstorm's early exit.
    throw Object.assign(new Error(result.error), { noReply: Boolean(result.noReply) });
  }
  if (!result.parsed || typeof result.parsed !== "object" || Array.isArray(result.parsed)) {
    throw new Error("Expected a JSON object from Ollama");
  }
  return result.parsed;
};

/**
 * Classify every eligible tab with Thinking off, then reconcile the proposals with
 * the model's verified Thinking value. A failed check discards the plan; failed
 * requests are retried and degrade to unsorted tabs or an unmerged plan.
 */
export const runOllamaBrainstorm = (tabs, rules, runContext = {}) =>
  runOllamaPass(tabs, runContext, "Ollama Brainstorm", async (host, model) => {
    const { signal, onProgress } = runContext;
    emitOllamaProgress(onProgress, "Checking the model...");
    const capability = await checkOllamaThinking(host, model, signal);
    if (signal?.aborted) return emptyPass2Result(true);
    if (!capability.think) throw new Error(describeThinkingRequirement(capability));

    const thinking = { host, model, think: capability.think };
    const fast = { ...thinking, think: false };

    const shared = tabs.length > BRAINSTORM_SHARED_NAMES_OVER;
    const batches = await runInOllamaBatches(tabs, runContext, (chunk, context, offset) => {
      const { deduped, origToDeduped } = preparePromptTabs(chunk, "Ollama Brainstorm");
      const weights = buildDedupTabWeights(origToDeduped, deduped.length);
      // Retries still stream (same timeouts) but must not rewind the progress bar.
      const quiet = { ...context, onProgress: context.onProgress && (() => {}) };
      return classifyBrainstormChunk(chunk, deduped, origToDeduped, rules, (prompt, attempt) =>
        generateMapping(
          { ...fast, sampling: brainstormSampling(false, attempt) }, prompt,
          attempt > 1 ? quiet : context, PROGRESS_STAGE.CLASSIFY, chunk.length, weights,
        ), { signal, failFast: offset === 0, sharedNames: context.sharedNames });
    }, {
      maxSize: CONFIG.AI_OLLAMA_BATCH_SIZE_DEFAULT,
      namesOf: shared ? (result) => result.proposals.map(({ name }) => name) : undefined,
    });

    if (!batches) return emptyPass2Result(true);
    return reconcileBrainstorm(batches, rules, (prompt, count) =>
      generateMapping(
        thinking, prompt,
        runContext, PROGRESS_STAGE.MERGE, count,
      ),
      { keywords: true, broad: true, shared, keepOnError: true, signal },
    );
  });

// --- Fresh classification (internal shared driver) --------------------------
// Used both by Fresh Rebuild and as unifiedClassifyOllama's zero-targets fallback.

const freshClassifyOllama = (allTabs, host, model, runContext = {}) =>
  runBatchedPass2(allTabs, runContext, (chunk, ctx) => freshClassifyChunk(chunk, host, model, ctx));

const freshClassifyChunk = async (allTabs, host, model, runContext = {}) => {
  const { signal, onProgress } = runContext || {};
  if (!allTabs?.length) return emptyPass2Result();
  if (signal?.aborted) return emptyPass2Result(true);

  const { deduped, origToDeduped } = preparePromptTabs(allTabs, "Ollama fresh");

  const snippets = await readTabSnippets(deduped, "Ollama fresh", runContext);
  if (signal?.aborted) return emptyPass2Result(true);

  const prompt = buildFreshPrompt(deduped, snippets, runContext.sharedNames);
  const r = await generateClassification(prompt, host, model, runContext, buildDedupTabWeights(origToDeduped, deduped.length), allTabs.length);
  if (r.aborted || signal?.aborted) return emptyPass2Result(true);
  if (!r.ok) throw new Error(`Ollama fresh: ${r.error}`);
  const parsed = r.parsed;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Ollama fresh: returned non-object JSON");
  }

  console.debug(`${LOG} Ollama fresh classification:`, parsed);

  const { newGroups, skipped, unsorted } = parseIndexedAssignments(allTabs, origToDeduped, parsed);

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
  return emptyPlan({ newGroups: finalized.groups, skipped, ...unsortedField(unsorted) });
};

// --- Unified classification -------------------------------------------------
// Each batch: one call where every tab gets an existing group, a new one, or "skipped", then a merge pass.

export const unifiedClassifyOllama = (unmatched, existingTargets, host, model, runContext = {}) =>
  runBatchedPass2(unmatched, runContext, (chunk, ctx) =>
    unifiedClassifyChunk(chunk, existingTargets, host, model, ctx), existingTargets);

const unifiedClassifyChunk = async (unmatched, existingTargets, host, model, runContext = {}) => {
  const { signal, onProgress } = runContext || {};
  if (!unmatched?.length) return emptyPass2Result();
  if (signal?.aborted) return emptyPass2Result(true);

  const validTargets = (existingTargets || []).filter((r) => r?.name);
  // No existing targets -> the fresh worker; the caller's batch loop already bounded this chunk.
  if (validTargets.length === 0) {
    return freshClassifyChunk(unmatched, host, model, runContext);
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

  const prompt = buildUnifiedPrompt(validTargets, deduped, snippets, runContext.sharedNames);
  const r = await generateClassification(prompt, host, model, runContext, buildDedupTabWeights(origToDeduped, deduped.length), unmatched.length);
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

  const { assignedToExisting, newGroups, skipped, unsorted } = parseIndexedAssignments(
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

  return { assignedToExisting, newGroups: finalized.groups, skipped, ...unsortedField(unsorted) };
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
    think: runContext?.thinking?.think,
    stage: PROGRESS_STAGE.MERGE,
    total: newGroups.length,
    message: "Combining similar groups with Ollama...",
  });
  if (r.aborted || signal?.aborted) return newGroups;
  if (!r.ok) {
    if (runContext.thinking?.think) throw new Error(r.error);
    console.warn(`${LOG} Ollama merge-pass failed (${r.errorType}: ${r.error}), keeping original groups`);
    return newGroups;
  }
  const parsed = r.parsed;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    if (runContext.thinking?.think) throw new Error("Expected a JSON object from Ollama");
    console.warn(`${LOG} Ollama merge-pass returned non-object, keeping original groups (got ${Array.isArray(parsed) ? "array" : typeof parsed})`);
    return newGroups;
  }

  console.log(`${LOG} Ollama merge-pass took ${Math.round(performance.now() - t0)}ms`);
  console.debug(`${LOG} Ollama merge-pass raw response:`, parsed);

  const origByLower = new Map(newGroups.map((g) => [g.name.toLowerCase(), g]));
  // A target naming a saved or proposed group takes that group's casing; saved wins.
  const knownNames = new Map(
    [...newGroups, ...existingTargets].map((g) => String(g?.name || "").trim()).map((n) => [n.toLowerCase(), n]),
  );
  const consumed = new Set();
  const byTarget = new Map();

  for (const [origName, targetRaw] of Object.entries(parsed)) {
    const origKey = String(origName || "").trim().toLowerCase();
    const targetName = stripMetaPrefix(String(targetRaw || "").trim());
    const targetLower = targetName.toLowerCase();
    const name = knownNames.get(targetLower) ?? cleanGroupName(targetName);
    if (!origKey || !name) continue;
    const src = origByLower.get(origKey);
    if (!src || consumed.has(origKey)) continue;
    consumed.add(origKey);

    if (!byTarget.has(targetLower)) {
      byTarget.set(targetLower, { name, tabs: [] });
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

/**
 * Toast text for a failed Ollama run. Thinking requirement messages are already
 * plain; other raw errors stay in the console.
 */
export const describeOllamaFailure = (e) => {
  const raw = String(e?.message || e);
  if (raw.includes("Thinking-capable")) return raw;
  return /non-object|JSON|empty response|no valid tab assignment/i.test(raw)
    ? "Ollama gave an unreadable answer. Try again, or try another model."
    : "Ollama could not finish. Check that it is running, then try again.";
};

const runOllamaPass = async (tabs, runContext, label, runFn) => {
  const { signal } = runContext || {};
  if (!tabs?.length) return emptyPass2Result();
  if (signal?.aborted) return emptyPass2Result(true);

  const host = runContext?.thinking?.host ?? getOllamaHost();
  const model = runContext?.thinking?.model ?? getOllamaModel();
  try {
    const result = await runFn(host, model);
    if (result?.aborted || signal?.aborted) return emptyPass2Result(true);
    return result;
  } catch (e) {
    if (signal?.aborted) return emptyPass2Result(true);
    console.error(`${LOG} ${label} failed:`, e);
    showToast(describeOllamaFailure(e));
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
    (host, model) => freshClassifyOllama(allTabs, host, model, runContext),
  );
