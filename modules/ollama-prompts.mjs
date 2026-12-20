// Zen Tab Wand - Ollama prompt builders.
//
// Pure string-building functions for the prompts we send to Ollama:
//   - classifyExisting  -> "fit each tab into one of the existing groups"
//   - unified           -> single-call existing-group routing + new topic groups
//   - fresh             -> Arc-Tidy: ignore existing groups, re-cluster everything
//   - merge             -> "consolidate overlapping categories and 1-tab stragglers"
//   - titleTerm         -> "map candidate title chips to rule categories"
//
// No side effects, no I/O, no `await`. Pulled out of ollama.mjs to keep the
// orchestrator file focused on flow rather than prose.

const MAX_DOMAINS_PER_CATEGORY = 6;
const TITLE_LIMIT = 120;

const SNIPPET_SIGNAL_GUIDE = `Some tabs include a Summary line with bracketed page metadata:
- [type: ...] - page format (article, video, product, profile, website, etc.)
- [site: ...] - brand or publication name (e.g. "BBC News", "YouTube")
- [topic: ...] - main page heading or subject
Use these signals as supporting clues to identify what each tab is about (not as rigid format buckets like Watching or Reading).`;

const SUBJECT_NOUN_EXAMPLES =
  '"Gaming", "Programming", "Cooking", "Shopping", "Travel", "Music", "News", or a shared product/tool like "Obsidian" or "Google" when 2+ tabs share it';

const SUBJECT_NOT_FORMAT_RULE =
  "Group tabs by what they are about, not by media format: a video, an article, and a forum thread about the same subject belong in that subject's group (do not split by format like Watching vs Reading).";

/**
 * Render category lines (`- Name: example1, example2`) from saved rules or live
 * workspace groups. Lists `domains` first and fills remaining slots (up to
 * MAX_DOMAINS_PER_CATEGORY) with `titleTerms` formatted as `title:"<term>"`.
 */
export const renderCategoryList = (rules) =>
  (rules || [])
    .filter((r) => r?.name)
    .map((r) => {
      const domainExamples = (r.domains || []).filter(Boolean).slice(0, MAX_DOMAINS_PER_CATEGORY);
      const remaining = MAX_DOMAINS_PER_CATEGORY - domainExamples.length;
      const titleExamples = remaining > 0
        ? (r.titleTerms || []).filter(Boolean).slice(0, remaining).map((t) => `title:"${t}"`)
        : [];
      const examples = [...domainExamples, ...titleExamples].join(", ");
      return examples ? `- ${r.name}: ${examples}` : `- ${r.name}`;
    })
    .join("\n");

const getSnippet = (snippets, i) => {
  if (!snippets) return "";
  if (snippets instanceof Map) return snippets.get(i) || "";
  return snippets[i] || "";
};

const hasSnippets = (snippets) => {
  if (!snippets) return false;
  if (snippets instanceof Map) {
    if (snippets.size === 0) return false;
    for (const value of snippets.values()) {
      if (value) return true;
    }
    return false;
  }
  return Array.isArray(snippets) && snippets.some(Boolean);
};

// "0. amazon.com - "Amazon.com - Spend less. Smile more."" with an optional
// indented "Summary:" line when a page snippet is provided.
const renderTabLine = (t, i, snippet) => {
  const title = (t.title || "").slice(0, TITLE_LIMIT).replace(/\s+/g, " ").trim();
  const host = t.hostname || "(no hostname)";
  const summaryLine = snippet ? `\n   Summary: "${snippet}"` : "";
  return `${i}. ${host} - "${title}"${summaryLine}`;
};

const renderTabList = (tabs, snippets) =>
  tabs.map((t, i) => renderTabLine(t, i, getSnippet(snippets, i))).join("\n");

// --- Classify (Phase 3: fit into existing) ----------------------------------

export const buildClassifyPrompt = (rules, unmatched, snippets = new Map()) => {
  const guide = hasSnippets(snippets) ? `\n\n${SNIPPET_SIGNAL_GUIDE}` : "";
  return `Categorize each browser tab into one of the existing groups below. Pick the group whose subject, topic, or examples best fit the tab.

Existing groups:
${renderCategoryList(rules)}${guide}

Tabs:
${renderTabList(unmatched, snippets)}

Output ONLY a JSON object mapping each tab number (as a string key) to the exact group name, or "none" if the tab does not genuinely fit any existing group.`;
};

// --- Unified (Phase 4b: single-call classify + invent) ----------------------

export const buildUnifiedPrompt = (existingTargets, unmatched, snippets) =>
  `Sort the browser tabs below into existing groups or clean new topic groups. Look at all tabs together before deciding.

Existing groups:
${renderCategoryList(existingTargets)}

${SNIPPET_SIGNAL_GUIDE}

For each tab, pick one of:
- An exact name from Existing groups when the tab genuinely fits that group's subject, topic, or examples (prefer matching an existing group over inventing a near-duplicate, but do not dump unrelated tabs into a catch-all)
- A concrete 1 to 2 word subject or topic noun in Title Case for tabs that do not fit any existing group (e.g. ${SUBJECT_NOUN_EXAMPLES})
- "skipped" for a lone tab that does not fit any existing group or share a topic with another tab

Guidelines:
- ${SUBJECT_NOT_FORMAT_RULE}
- Each new group should normally cover at least 2 tabs; avoid creating an "Other" or "Misc" junk bucket.
- Do not echo a tab's raw hostname or page title as a group name.
- Do not include meta words like "new", "category", "label", "topic", or "skipped" inside a group name.

Tabs:
${renderTabList(unmatched, snippets)}

Output ONLY a JSON object mapping each tab number (as a string key) to the chosen group name or "skipped".`;

// --- Fresh (Phase 4c: Arc-Tidy - ignore existing, re-cluster all) -----------

export const buildFreshPrompt = (tabs, snippets) =>
  `Look at all these browser tabs and group them into clean, concrete topic categories from scratch. Ignore any current grouping.

Tabs:
${renderTabList(tabs, snippets)}

${SNIPPET_SIGNAL_GUIDE}

Guidelines:
- Name each group with a concrete 1 to 2 word subject or topic noun in Title Case (for example: ${SUBJECT_NOUN_EXAMPLES}).
- ${SUBJECT_NOT_FORMAT_RULE}
- Aim for 3 to 6 broad buckets total. Every group should have at least 2 tabs.
- Use "skipped" for true singletons that do not belong with any other tab instead of inventing an "Other" or "Misc" junk bucket.
- Do not echo a raw hostname or page title as a group name.

Output ONLY a JSON object mapping each tab number (as a string key) to the chosen group name or "skipped".
Example:
{"0": "Gaming", "1": "Gaming", "2": "Programming", "3": "skipped"}`;

// --- Merge (Phase 4b polish: consolidate overlapping categories) ------------
//
// The schema is a flat key-value map (original -> target) rather than nested
// arrays of objects. Small LLMs reliably emit this shape; nested arrays of
// {name, from:[]} consistently produced bad JSON in testing.

export const buildMergePrompt = (newGroups, existingTargets = []) => {
  const categoryLines = newGroups.map((g) => {
    const count = g.tabs.length;
    const tabSummaries = g.tabs.map((t) => {
      const host = t.hostname || "(no host)";
      const title = (t.title || "").slice(0, 60).replace(/\s+/g, " ").trim();
      return title ? `${host}: ${title}` : host;
    }).join("; ");
    return `- "${g.name}" (${count} ${count === 1 ? "tab" : "tabs"}) - ${tabSummaries}`;
  }).join("\n");

  const existingList = existingTargets?.length ? renderCategoryList(existingTargets) : "";
  const existingSection = existingList
    ? `\n\nExisting groups (valid merge targets, NOT JSON keys):\n${existingList}`
    : "";
  const existingTargetNote = existingList
    ? ", or an exact name from Existing groups"
    : "";

  return `Review the proposed browser tab categories below. Consolidate synonymous or overlapping topics and fold 1-tab stragglers into a broader topic${existingList ? " or a matching Existing group" : ""}, while keeping genuinely distinct multi-tab topics as themselves.

Categories to review:
${categoryLines}${existingSection}

Rules:
- Merge synonymous or overlapping categories under one concrete 1 to 2 word subject noun in Title Case (e.g. "Games" and "Gaming News" -> "Gaming").
- Fold 1-tab categories into a broader related topic${existingList ? " or an exact Existing group" : ""} when they fit naturally.
- Keep genuinely distinct multi-tab topics as themselves (map "Topic" to "Topic").
- JSON keys MUST ONLY come from Categories to review above (use exact names).
- JSON values may be a broader 1 to 2 word subject noun, the original name${existingTargetNote}.

Output ONLY a JSON object mapping each category name from Categories to review to its target name.
Example:
{
  "Games": "Gaming",
  "Gaming News": "Gaming",
  "Recipes": "Cooking",
  "Baking": "Cooking",
  "Programming": "Programming",
  "Office Supplies": "Shopping"
}`;
};

export const buildTitleTermPrompt = (rules, candidates, mode = "simple") => {
  const candidateLines = candidates.map((c, i) => {
    const titles = (c.titles || []).slice(0, 3).map((t) => `"${String(t).replace(/\s+/g, " ").slice(0, TITLE_LIMIT)}"`).join("; ");
    const snippets = mode === "complex" && c.snippets?.length
      ? `\n   Page context: ${c.snippets.slice(0, 2).map((s) => `"${String(s).replace(/\s+/g, " ").slice(0, 180)}"`).join("; ")}`
      : "";
    return `${i}. ${c.term} — seen in titles: ${titles}${snippets}`;
  }).join("\n");

  return `Assign each candidate title chip below to a browser rule category.

Important:
- Categorize the chip by what it means in the page titles and context.
- Do not categorize solely by the hostname or provider where the title appeared.
- Prefer distinctive nouns, names, acronyms, products, projects, fandoms, topics, or technologies over generic page/action words.
- Use an existing label when it fits. Otherwise invent a short Title Case label.
- Use "none" when the keyword is too generic or you cannot infer a useful topic.

Existing labels:
${renderCategoryList(rules)}

Candidate chips:
${candidateLines}

Output ONLY a JSON object mapping each exact chip text to its chosen label or "none".
Example:
{
  "Commander": "Card Games",
  "calendar": "Productivity"
}`;
};
