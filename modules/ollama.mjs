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
  buildClusterPrompt,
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
 * Run the optional merge pass and name-collision dedupe over newly proposed
 * Ollama groups, honoring `runContext.signal` before and after every step.
 * Returns `{ groups, aborted: true }` if cancelled so callers never swallow aborts.
 */
const finalizeOllamaNewGroups = async (newGroups, host, model, rules, runContext = {}) => {
  const { signal } = runContext || {};
  let groups = newGroups;
  if (signal?.aborted) return { groups: [], aborted: true };
  if (groups.length >= 2) {
    try {
      groups = await mergeNewCategoriesPass(groups, host, model, runContext);
    } catch (e) {
      if (signal?.aborted) return { groups: [], aborted: true };
      console.warn(`${LOG} Ollama merge-pass errored - keeping un-merged groups:`, e);
    }
  }
  if (signal?.aborted) return { groups: [], aborted: true };
  groups = await resolveOllamaNameCollisions(groups, rules, runContext);
  if (signal?.aborted) return { groups: [], aborted: true };
  return { groups, aborted: false };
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
  const prompt = buildClassifyPrompt(rules, unmatched);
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

  // Case-insensitive match; small models occasionally hallucinate names not in the list — those fall back to null.
  const nameByLower = new Map(groupNames.map((n) => [n.toLowerCase(), n]));
  const rejections = [];
  const out = new Map();
  for (const [key, value] of Object.entries(parsed)) {
    const idx = Number.parseInt(key, 10);
    if (!Number.isFinite(idx) || idx < 0 || idx >= unmatched.length) continue;
    const v = String(value || "").trim();
    if (!v || v.toLowerCase() === "none") { out.set(idx, null); continue; }
    const canonical = nameByLower.get(v.toLowerCase());
    if (canonical) {
      out.set(idx, canonical);
    } else {
      rejections.push(`${unmatched[idx]?.hostname || `tab${idx}`} → "${v}"`);
      out.set(idx, null);
    }
  }
  if (rejections.length > 0) {
    console.warn(`${LOG} Ollama returned ${rejections.length} category name(s) not in rules — treated as no match: ${rejections.join(", ")}`);
  }
  for (let i = 0; i < unmatched.length; i++) if (!out.has(i)) out.set(i, null);
  return out;
};

// ─── Cluster leftover tabs into new groups ───────────────────────────────────
// Still used when there are no existing rules — the unified prompt has nothing to compare against then.

const clusterUnmatchedNewGroups = async (leftover, host, model, runContext = {}) => {
  const { signal, onProgress } = runContext || {};
  if (!leftover?.length) return { groups: [], skipped: [] };
  if (signal?.aborted) return { groups: [], skipped: [], aborted: true };
  const prompt = buildClusterPrompt(leftover);

  emitOllamaProgress(onProgress);
  const r = await ollamaGenerateJson(host, model, prompt, signal);
  if (r.aborted || signal?.aborted) return { groups: [], skipped: [], aborted: true };
  if (!r.ok) throw new Error(`Ollama cluster: ${r.error}`);

  console.debug(`${LOG} Ollama raw clustering:`, r.parsed);

  const validIdx = (i) => Number.isFinite(i) && i >= 0 && i < leftover.length;
  const seen = new Set();
  const groups = [];
  for (const g of Array.isArray(r.parsed?.groups) ? r.parsed.groups : []) {
    const name = String(g?.name || "").trim();
    if (!name) continue;
    const indices = Array.isArray(g?.tabs) ? g.tabs.filter(validIdx) : [];
    const tabs = [];
    for (const i of indices) {
      if (seen.has(i)) continue;
      seen.add(i);
      tabs.push(leftover[i]);
    }
    if (tabs.length > 0) groups.push({ name, tabs });
  }
  const skipped = leftover.filter((_, i) => !seen.has(i));
  return { groups, skipped };
};

// ─── Unified classification ──────────────────────────────────────────────────
// Single call: each tab gets an existing category, a new one, or "skipped". Followed by a merge pass.

export const unifiedClassifyOllama = async (unmatched, rules, host, model, runContext = {}) => {
  const { signal, onProgress } = runContext || {};
  if (!unmatched?.length) return emptyPass2Result();
  if (signal?.aborted) return emptyPass2Result(true);

  // No existing rules -> falls back to the dedicated cluster prompt (unified prompt has no categories section to render).
  if (!rules.some((r) => r?.name)) {
    const c = await clusterUnmatchedNewGroups(unmatched, host, model, runContext);
    if (c.aborted || signal?.aborted) return emptyPass2Result(true);
    return { assignedToExisting: [], newGroups: c.groups, skipped: c.skipped };
  }

  const { deduped, origToDeduped } = dedupByHostAndTitle(unmatched, "Ollama");

  // Read local page metadata (zero network requests); missing entries fall back to "".
  const snippets = await readTabSnippets(deduped, "Ollama", runContext);
  if (signal?.aborted) return emptyPass2Result(true);
  console.groupCollapsed(`${LOG} Ollama snippet detail (collapse)`);
  console.log(
    `${LOG} Ollama snippet detail:\n` +
    deduped.map((t, i) => `  ${t.hostname || "(no host)"} → ${snippets[i] ? `"${snippets[i].slice(0, 80)}${snippets[i].length > 80 ? "…" : ""}"` : "(no snippet)"}`).join("\n")
  );
  console.groupEnd();

  const prompt = buildUnifiedPrompt(rules, deduped, snippets);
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

  const ruleNameByLower = new Map(
    rules.filter((r) => r?.name).map((r) => [r.name.toLowerCase(), r.name])
  );

  const assignedToExisting = [];
  const newGroupsByKey = new Map();
  const skipped = [];

  for (let i = 0; i < unmatched.length; i++) {
    const dedupIdx = origToDeduped[i];
    const value = parsed[dedupIdx] !== undefined ? parsed[dedupIdx] : parsed[String(dedupIdx)];
    const raw = stripMetaPrefix(value == null ? "" : String(value).trim());
    const lower = raw.toLowerCase();

    if (!raw || lower === "skipped" || lower === "none") {
      skipped.push(unmatched[i]);
      continue;
    }

    const canonicalExisting = ruleNameByLower.get(lower);
    if (canonicalExisting) {
      assignedToExisting.push({ tabInfo: unmatched[i], groupName: canonicalExisting, similarity: 1.0 });
      continue;
    }

    // Group by case-insensitive key so "Gaming" and "gaming" still co-cluster.
    if (!newGroupsByKey.has(lower)) {
      newGroupsByKey.set(lower, { name: raw, tabs: [] });
    }
    newGroupsByKey.get(lower).tabs.push(unmatched[i]);
  }

  // Merge pass and name-collision dedupe. No post-filter: 1-tab survivors are
  // honored as the model's intent; `rules` seeds disambiguation names.
  const finalized = await finalizeOllamaNewGroups([...newGroupsByKey.values()], host, model, rules, runContext);
  if (finalized.aborted) return emptyPass2Result(true);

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

const mergeNewCategoriesPass = async (newGroups, host, model, runContext = {}) => {
  const { signal, onProgress } = runContext || {};
  if (signal?.aborted || !newGroups || newGroups.length < 2) return newGroups;
  const prompt = buildMergePrompt(newGroups);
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
    const targetName = String(targetRaw || "").trim();
    if (!origKey || !targetName) continue;
    const src = origByLower.get(origKey);
    if (!src) continue;
    if (consumed.has(origKey)) continue;
    consumed.add(origKey);

    const targetKey = targetName.toLowerCase();
    if (!byTarget.has(targetKey)) {
      byTarget.set(targetKey, { name: targetName, tabs: [] });
    }
    byTarget.get(targetKey).tabs.push(...src.tabs);
  }

  const merged = [...byTarget.values()];

  // Defensive: any category the model omitted from the merge plan is kept as-is.
  for (const g of newGroups) {
    if (!consumed.has(g.name.toLowerCase())) {
      console.log(`${LOG} Ollama merge-pass omitted "${g.name}" — keeping unchanged`);
      merged.push(g);
    }
  }
  return merged;
};

// ─── Pass 2 drivers (public API for click-handler) ───────────────────────────

/**
 * Same return shape as runPass2 in ai.mjs so applyPass2() can consume it unchanged.
 * @returns Promise<{ assignedToExisting, newGroups, skipped, failed? }>
 */
export const runPass2Ollama = async (unmatched, rules, runContext = {}) => {
  const { signal } = runContext || {};
  if (!unmatched?.length) return emptyPass2Result();
  if (signal?.aborted) return emptyPass2Result(true);

  const host = getOllamaHost();
  const model = getOllamaModel();
  try {
    const result = await unifiedClassifyOllama(unmatched, rules, host, model, runContext);
    if (result?.aborted || signal?.aborted) return emptyPass2Result(true);
    return result;
  } catch (e) {
    if (signal?.aborted) return emptyPass2Result(true);
    console.error(`${LOG} Ollama unified classification failed:`, e);
    showToast(`Ollama classification failed: ${e.message || e}`);
    return { ...emptyPass2Result(), skipped: unmatched, failed: e.message || String(e) };
  }
};

/**
 * "Fresh Rebuild" mode - considers ALL eligible tabs and re-groups from
 * scratch, ignoring existing rules. `assignedToExisting` is always empty.
 * @returns Promise<{ assignedToExisting, newGroups, skipped, aborted?, failed? }>
 */
export const runPass2OllamaFresh = async (allTabs, runContext = {}) => {
  const { signal, onProgress } = runContext || {};
  if (!allTabs?.length) return emptyPass2Result();
  if (signal?.aborted) return emptyPass2Result(true);

  const host = getOllamaHost();
  const model = getOllamaModel();

  try {
    const { deduped, origToDeduped } = dedupByHostAndTitle(allTabs, "Ollama fresh");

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
    if (!r.ok) {
      console.error(`${LOG} Ollama fresh failed (${r.errorType}):`, r.error);
      showToast(`Ollama fresh classification failed: ${r.error}`);
      return { ...emptyPass2Result(), skipped: allTabs, failed: r.error };
    }
    const parsed = r.parsed;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      console.warn(`${LOG} Ollama fresh: non-object JSON, returning all as skipped`);
      return { ...emptyPass2Result(), skipped: allTabs };
    }

    console.debug(`${LOG} Ollama fresh classification:`, parsed);

    const newGroupsByKey = new Map();
    const skipped = [];
    for (let i = 0; i < allTabs.length; i++) {
      const dedupIdx = origToDeduped[i];
      const value = parsed[dedupIdx] !== undefined ? parsed[dedupIdx] : parsed[String(dedupIdx)];
      const raw = stripMetaPrefix(value == null ? "" : String(value).trim());
      const lower = raw.toLowerCase();
      if (!raw || lower === "skipped" || lower === "none") {
        skipped.push(allTabs[i]);
        continue;
      }
      if (!newGroupsByKey.has(lower)) {
        newGroupsByKey.set(lower, { name: raw, tabs: [] });
      }
      newGroupsByKey.get(lower).tabs.push(allTabs[i]);
    }

    // Merge pass and name-collision dedupe; no `rules` arg since Fresh Rebuild ignores rules.
    const finalized = await finalizeOllamaNewGroups([...newGroupsByKey.values()], host, model, undefined, runContext);
    if (finalized.aborted) return emptyPass2Result(true);
    return { assignedToExisting: [], newGroups: finalized.groups, skipped };
  } catch (e) {
    if (signal?.aborted) return emptyPass2Result(true);
    console.error(`${LOG} Ollama fresh classification failed:`, e);
    showToast(`Ollama fresh classification failed: ${e.message || e}`);
    return { ...emptyPass2Result(), skipped: allTabs, failed: e.message || String(e) };
  }
};
