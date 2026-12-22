// Brainstorm prompts and local reconciliation. All tab membership stays local.
import { buildBrainstormClassifyPrompt, buildBrainstormReconcilePrompt, compact } from "./ollama-prompts.mjs";
import { proposalKeywords } from "./brainstorm-keywords.mjs";
import { matchesDomain, matchesTitle } from "./ordering.mjs";
import { LOG } from "./config.mjs";
import { cleanGroupName, isExplicitSkip, MAX_LABEL } from "./preview-plan.mjs";

const RECONCILE_WINDOW = 48;
const MAX_SUGGESTIONS = 12;
const SAVED_ID = /^s\d+$/i;
const CLASSIFY_ATTEMPTS = 3;
const BASE_SEED = 42;
const labelKey = (value) => value.trim().toLowerCase();

/**
 * Rank saved destinations with matching tabs first and cap the prompt summary.
 * Only prompt display values are truncated. The stable IDs keep the real names.
 */
const suggestDestinations = (rules, tabs, proposals = []) => {
  const shownNames = new Set(proposals.map(({ name }) => labelKey(name)));
  return rules
    .map((rule, index) => {
      const name = labelKey(rule.name);
      const relevant = shownNames.has(name) || tabs.some(({ currentGroup, hostname, title }) =>
        labelKey(currentGroup || "") === name ||
        rule.domains?.some((domain) => matchesDomain(hostname, domain)) ||
        rule.titleTerms?.some((term) => matchesTitle(title, term))
      );
      return { id: `s${index}`, rule, relevant };
    })
    .sort((a, b) => Number(b.relevant) - Number(a.relevant))
    .slice(0, MAX_SUGGESTIONS)
    .map(({ id, rule }) => ({
      id,
      name: rule.name,
      summary: [
        id,
        compact(rule.name, MAX_LABEL),
        [...(rule.domains || []).slice(0, 2), ...(rule.titleTerms || []).slice(0, 1)]
          .map((value) => compact(value, 32)),
      ],
    }));
};

const describeTab = ({ hostname, title }) => [compact(hostname, 60), compact(title, 84)];

/**
 * Accept only a known saved ID or a bounded, printable category label.
 * Missing and invalid values fall back to the caller's existing disposition.
 */
const readDestination = (value, savedById) => {
  if (typeof value !== "string") return "";
  const name = value.trim();
  if (savedById.has(name)) return savedById.get(name);
  return SAVED_ID.test(name) ? "" : cleanGroupName(value);
};

/**
 * Ollama options for Brainstorm and any Thinking request, or undefined for the
 * transport default. Thinking and retries leave temperature to the model:
 * forcing 0 can loop until the context is full. Each retry gets its own seed.
 */
export const brainstormSampling = (think, attempt = 1) => {
  if (attempt > 1) return { seed: BASE_SEED + attempt - 1 };
  return think ? { seed: BASE_SEED } : undefined;
};

/**
 * Ask for the still unanswered rows, up to three times, against one destination
 * list. Only requested keys are read, so a resolved row is never overwritten.
 * Returns answers by row index ("" means none) with the last request error, or
 * null on abort. `failFast` throws when no attempt got an HTTP reply.
 */
const classifyRows = async (rows, destinations, generate, { signal, failFast, sharedNames }) => {
  const savedById = new Map(destinations.map(({ id, name }) => [id, name]));
  const idByName = new Map(destinations.map(({ id, name }) => [labelKey(name), id]));
  const answers = new Map();
  let error;
  let unreached = 0;
  for (let attempt = 1; attempt <= CLASSIFY_ATTEMPTS; attempt++) {
    const pending = rows.filter(([index]) => !answers.has(index));
    if (!pending.length) break;
    const chosen = new Set([...answers.values()].filter(Boolean)
      .map((name) => idByName.get(labelKey(name)) ?? name));
    let mapping;
    try {
      mapping = await generate(buildBrainstormClassifyPrompt(pending, destinations, [...chosen], sharedNames), attempt);
    } catch (e) {
      if (signal?.aborted) throw e;
      error = e;
      if (e.noReply) unreached++;
      console.warn(`${LOG} Brainstorm classification attempt ${attempt} failed: ${e.message}`);
      continue;
    }
    if (!mapping) return null;
    for (const [index] of pending) {
      const name = readDestination(mapping[index], savedById);
      if (name || isExplicitSkip(mapping[index])) answers.set(index, name);
    }
  }
  if (failFast && unreached === CLASSIFY_ATTEMPTS) throw error;
  return { answers, error };
};

/**
 * Classify one bounded chunk and expand deduplicated indices to original tabs.
 * `generate(prompt, attempt)` returns a mapping, null on abort, or throws.
 * Rows never answered land in both `skipped` (stays in place) and `unsorted`.
 */
export const classifyBrainstormChunk = async (tabs, deduped, indices, rules, generate, options = {}) => {
  const destinations = suggestDestinations(rules, tabs);
  const rows = deduped.map((tab, index) => [index, ...describeTab(tab)]);
  const result = await classifyRows(rows, destinations, generate, options);
  if (!result) return { aborted: true };
  const { answers, error } = result;

  const proposals = new Map();
  const skipped = [];
  const unsorted = [];
  for (const [index, tab] of tabs.entries()) {
    const name = answers.get(indices[index]);
    if (!name) {
      skipped.push(tab);
      if (name === undefined) unsorted.push(tab);
      continue;
    }
    const key = labelKey(name);
    if (!proposals.has(key)) proposals.set(key, { name, tabs: [] });
    proposals.get(key).tabs.push(tab);
  }
  return { proposals: [...proposals.values()], skipped, unsorted, answered: answers.size, error };
};

// Batches name groups independently, so equal names (ignoring case) share one row.
const combineByName = (proposals) => {
  const byName = new Map();
  for (const { name, tabs } of proposals) {
    const key = labelKey(name);
    if (!byName.has(key)) byName.set(key, { name, tabs: [] });
    for (const tab of tabs) byName.get(key).tabs.push(tab);
  }
  return [...byName.values()];
};

/**
 * Reconcile by stable proposal ID. Large plans use consecutive windows of 48
 * proposals. Every original membership survives even when a mapping is omitted.
 * `evidence.keywords` sends globally ranked terms instead of a sample title.
 * `evidence.keepOnError` keeps a failed window's names and sets `mergeFailed`.
 * Throws when classified batches got no valid answer anywhere in the run.
 */
export const reconcileBrainstorm = async (batches, rules, generate, evidence = {}) => {
  if (batches.length && batches.every((batch) => batch.answered === 0)) {
    throw batches.find((batch) => batch.error)?.error ??
      new Error("Brainstorm classification returned no valid tab assignment");
  }
  let mergeFailed = false;
  const proposals = combineByName(batches.flatMap((batch) => batch.proposals));
  const words = evidence.keywords ? proposalKeywords(proposals) : null;
  const finalGroups = new Map();
  for (let offset = 0; offset < proposals.length; offset += RECONCILE_WINDOW) {
    const window = proposals.slice(offset, offset + RECONCILE_WINDOW);
    const samples = window.flatMap(({ tabs }) => tabs.slice(0, 2));
    const destinations = suggestDestinations(rules, samples, window);
    const savedById = new Map(destinations.map(({ id, name }) => [id, name]));
    const rows = window.map(({ name, tabs }, index) => [
      `p${offset + index}`, compact(name, MAX_LABEL), tabs.length,
      words ? words[offset + index] : describeTab(tabs[0]),
    ]);
    let mapping;
    try {
      mapping = await generate(buildBrainstormReconcilePrompt(rows, destinations, evidence), window.length);
    } catch (e) {
      if (evidence.signal?.aborted) return { aborted: true };
      if (!evidence.keepOnError) throw e;
      console.warn(`${LOG} Ollama final merge failed, keeping original names: ${e.message}`);
      mergeFailed = true;
      mapping = {};
    }
    if (!mapping) return { aborted: true };
    for (const [index, { name, tabs }] of window.entries()) {
      const target = readDestination(mapping[rows[index][0]], savedById) || name;
      const key = labelKey(target);
      if (!finalGroups.has(key)) finalGroups.set(key, { name: target, tabs: [] });
      for (const tab of tabs) finalGroups.get(key).tabs.push(tab);
    }
  }

  const savedByName = new Map(rules.map(({ name }) => [labelKey(name), name]));
  const assignedToExisting = [];
  const newGroups = [];
  for (const [key, group] of finalGroups) {
    const groupName = savedByName.get(key);
    if (groupName) {
      for (const tabInfo of group.tabs) assignedToExisting.push({ tabInfo, groupName });
    } else {
      newGroups.push(group);
    }
  }
  return {
    assignedToExisting,
    newGroups,
    skipped: batches.flatMap((batch) => batch.skipped),
    unsorted: batches.flatMap((batch) => batch.unsorted ?? []),
    ...(mergeFailed && { mergeFailed }),
  };
};
