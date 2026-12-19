// Zen Tab Wand: zero-network local page metadata extraction.
//
// Extracts structured classification snippets for AI sorting without making
// any network requests or waking lazy/discarded tabs:
//   Tier 1 (loaded tabs): Zen's PageInfo JSWindowActor
//   Tier 2 (unloaded tabs or missing description): Places history metadata cache
//   Last resort (only if loaded tab's PageInfo failed and Places missed): tab.description
//   Tier 3 (uncached fallback): ""

import { PROGRESS_PHASE } from "./progress-tracker.mjs";

export const SNIPPET_MAX_CHARS = 400;

const DEFAULT_CONCURRENCY = 6;
const DEFAULT_TIMEOUT_MS = 500;
const PLACES_MODULE_URI = "resource://gre/modules/PlacesUtils.sys.mjs";

const cleanText = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

const isHttpUrl = (url) =>
  typeof url === "string" && (url.startsWith("http://") || url.startsWith("https://"));

// Distinguish tab info wrappers ({ _tab, url, title, hostname }) from raw <tab> elements.
const isTabInfo = (input) =>
  "_tab" in input || (
    !("linkedBrowser" in input) &&
    !("_linkedBrowser" in input) &&
    !("linkedPanel" in input) &&
    !("hasAttribute" in input) &&
    !("discarded" in input) &&
    !("description" in input)
  );

// Resolve a tab info object or raw <tab> into its DOM handle, URL, and title
// without accessing browsingContext or touching lazy browser state.
const resolveTabInput = (tabOrInfo) => {
  if (!tabOrInfo || typeof tabOrInfo !== "object") {
    return { tab: null, url: "", title: "" };
  }
  const tab = isTabInfo(tabOrInfo) ? (tabOrInfo._tab || null) : tabOrInfo;
  const url = String(
    tabOrInfo.url ||
    tab?.linkedBrowser?.currentURI?.spec ||
    tab?._linkedBrowser?.currentURI?.spec ||
    ""
  );
  const title = String(
    tabOrInfo.title ||
    tab?.getAttribute?.("label") ||
    ""
  );
  return { tab, url, title };
};

/**
 * Check whether a tab (or tab info wrapper) is currently loaded in memory.
 * Checks XUL <tab> state (pending attribute, discarded attribute, linkedPanel
 * cleared to null) plus defensive .discarded property so callers never trigger
 * lazy tab restoration or actor IPC on sleeping tabs.
 */
export const isTabLoaded = (tabOrInfo) => {
  const { tab } = resolveTabInput(tabOrInfo);
  if (!tab) return false;
  if (tab.hasAttribute?.("pending")) return false;
  if (tab.hasAttribute?.("discarded")) return false;
  if ("linkedPanel" in tab && !tab.linkedPanel) return false;
  if (tab.discarded) return false;
  return true;
};

/**
 * Deduplicate items by key while preferring a loaded tab over an unloaded
 * sibling for the same key. Returns { deduped, origToDeduped } so callers
 * can map results back to every original entry without losing order.
 */
export const deduplicatePreferLoaded = (items, getKey, getTab = (item) => item) => {
  const indexByKey = new Map();
  const deduped = [];
  const origToDeduped = [];
  for (const item of items || []) {
    const key = getKey(item);
    const existingIdx = indexByKey.get(key);
    if (existingIdx !== undefined) {
      if (!isTabLoaded(getTab(deduped[existingIdx])) && isTabLoaded(getTab(item))) {
        deduped[existingIdx] = item;
      }
      origToDeduped.push(existingIdx);
      continue;
    }
    const idx = deduped.length;
    indexByKey.set(key, idx);
    deduped.push(item);
    origToDeduped.push(idx);
  }
  return { deduped, origToDeduped };
};

/**
 * Pick one representative tab per non-empty hostname, preferring a loaded tab
 * over a pending or discarded tab so Tier 1 PageInfo metadata is available
 * whenever any sibling tab for that hostname is already awake.
 */
export const selectHostnameRepresentatives = (tabs) =>
  deduplicatePreferLoaded(
    (tabs || []).filter((t) => Boolean(t?.hostname)),
    (t) => t.hostname,
  ).deduped;

/**
 * Format structured page metadata into the tagged snippet format expected by
 * Local Fresh signal parsing ([type:], [site:], [topic:]) and Ollama prompts.
 * Omits empty tags, drops topic when redundant with title or description, and
 * truncates the final string to SNIPPET_MAX_CHARS.
 */
export const formatPageSnippet = ({
  ogType = "",
  ogSiteName = "",
  topic = "",
  description = "",
  title = "",
} = {}) => {
  const typeText = cleanText(ogType);
  const siteText = cleanText(ogSiteName);
  const topicText = cleanText(topic);
  const descText = cleanText(description);
  const titleText = cleanText(title);

  const parts = [];
  if (typeText) parts.push(`[type: ${typeText.slice(0, 30)}]`);
  if (siteText) parts.push(`[site: ${siteText.slice(0, 40)}]`);
  const topicLower = topicText.toLowerCase();
  if (
    topicText &&
    topicLower !== descText.toLowerCase() &&
    topicLower !== titleText.toLowerCase()
  ) {
    parts.push(`[topic: ${topicText.slice(0, 100)}]`);
  }
  if (descText) parts.push(descText.slice(0, 250));

  if (parts.length === 0) return "";
  return parts.join(" ").replace(/\s+/g, " ").slice(0, SNIPPET_MAX_CHARS).trim();
};

// Parse PageInfo's metaViewRows ([key, content] pairs) into normalized fields.
// Keeps the first non-empty value per lowercased key and ignores falsy entries.
const parseMetaViewRows = (metaViewRows) => {
  const byKey = new Map();
  if (Array.isArray(metaViewRows)) {
    for (const row of metaViewRows) {
      if (!Array.isArray(row) || row.length < 2) continue;
      const key = cleanText(row[0]).toLowerCase();
      const val = cleanText(row[1]);
      if (!key || !val || byKey.has(key)) continue;
      byKey.set(key, val);
    }
  }
  return {
    description:
      byKey.get("description") ||
      byKey.get("og:description") ||
      byKey.get("twitter:description") ||
      "",
    ogType: byKey.get("og:type") || "",
    ogSiteName: byKey.get("og:site_name") || "",
    topic: byKey.get("og:title") || "",
  };
};

// Race a promise against a timeout, resolving to null on timeout or rejection
// so late errors after timeout never become unhandled rejections.
const withTimeout = async (promise, timeoutMs) => {
  const safePromise = Promise.resolve(promise).catch(() => null);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return safePromise;

  let timer = null;
  try {
    return await Promise.race([
      safePromise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
};

// Query Zen 1.27b's child-only PageInfo JSWindowActor for live <meta> rows.
// Guarded against Fission window-global swaps, chrome pages, and closed tabs.
const defaultGetPageInfo = async (tab) => {
  const windowGlobal = tab?.linkedBrowser?.browsingContext?.currentWindowGlobal;
  const actor = windowGlobal?.getActor?.("PageInfo");
  if (!actor?.sendQuery) return null;
  return actor.sendQuery("PageInfo:getData");
};

// Resolve PlacesUtils from globalThis first (for tests and chrome scopes that
// expose it directly), falling back to ChromeUtils.importESModule.
const resolvePlacesUtils = () => {
  if (globalThis.PlacesUtils) return globalThis.PlacesUtils;
  try {
    const mod = globalThis.ChromeUtils?.importESModule?.(PLACES_MODULE_URI);
    return mod?.PlacesUtils || null;
  } catch {
    return null;
  }
};

// Read cached page metadata from Firefox Places without making network requests.
const defaultFetchPlacesMeta = async (url) => {
  const placesUtils = resolvePlacesUtils();
  const info = await placesUtils?.history?.fetch?.(url, { includeMeta: true });
  if (!info) return null;
  return {
    description: info.description || "",
    siteName: info.siteName || "",
  };
};

// Safely execute an async metadata reader under a timeout, returning null on throw.
const safeQuery = (fn, arg, timeoutMs) => {
  try {
    return withTimeout(Promise.resolve().then(() => fn(arg)), timeoutMs);
  } catch {
    return Promise.resolve(null);
  }
};

/**
 * Extract a structured local metadata snippet for a single tab or tab info object.
 * Loaded http(s) tabs query PageInfo:getData (Tier 1) and overwrite description
 * unconditionally when live metaViewRows are returned so stale cross-navigation
 * tab.description values never leak. Unloaded tabs or missing descriptions fall
 * back to URL-keyed Places history meta (Tier 2). Unkeyed tab.description is
 * used only when PageInfo failed and Places missed; uncached pages return "".
 */
export const extractTabSnippet = async (tabOrInfo, options = {}) => {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
    getPageInfo = defaultGetPageInfo,
    fetchPlacesMeta = defaultFetchPlacesMeta,
  } = options;

  const { tab, url, title } = resolveTabInput(tabOrInfo);
  if (!isHttpUrl(url) || signal?.aborted) return "";

  const meta = {
    ogType: "",
    ogSiteName: "",
    topic: "",
    description: "",
    title,
  };

  const loaded = isTabLoaded(tab);
  let livePageInfoRead = false;

  if (loaded) {
    const pageInfo = await safeQuery(getPageInfo, tab, timeoutMs);
    if (pageInfo?.metaViewRows) {
      livePageInfoRead = true;
      const parsed = parseMetaViewRows(pageInfo.metaViewRows);
      meta.ogType = parsed.ogType;
      meta.ogSiteName = parsed.ogSiteName;
      meta.topic = parsed.topic;
      meta.description = parsed.description;
    }
  }

  if (!meta.description && !signal?.aborted) {
    const places = await safeQuery(fetchPlacesMeta, url, timeoutMs);
    if (places) {
      const placesDesc = cleanText(places.description);
      const placesSite = cleanText(places.siteName);
      if (placesDesc) meta.description = placesDesc;
      if (!meta.ogSiteName && placesSite) meta.ogSiteName = placesSite;
    }
  }

  // Gecko never clears tab.description across onLocationChange, so only use it
  // as a last resort when live PageInfo failed and URL-keyed Places missed.
  if (loaded && !livePageInfoRead && !meta.description && !signal?.aborted) {
    meta.description = cleanText(tab.description);
  }

  return formatPageSnippet(meta);
};

/**
 * Extract local metadata snippets for a list of tabs with bounded concurrency.
 * Honors options.signal?.aborted between items, invokes options.onProgress with
 * { phase: "metadata", completed, total }, and returns an array aligned with
 * tabInfos ("" for skipped, uncached, or unstarted items after abort).
 */
export const extractTabSnippets = async (tabInfos, options = {}) => {
  const items = Array.isArray(tabInfos) ? tabInfos : [];
  const total = items.length;
  const results = new Array(total).fill("");
  if (total === 0) return results;

  const {
    concurrency = DEFAULT_CONCURRENCY,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
    onProgress,
    getPageInfo,
    fetchPlacesMeta,
  } = options;

  const cap = Number.isFinite(concurrency) && concurrency > 0
    ? Math.floor(concurrency)
    : DEFAULT_CONCURRENCY;
  const workerCount = Math.max(1, Math.min(total, cap));

  let nextIndex = 0;
  let completed = 0;

  const worker = async () => {
    while (!signal?.aborted) {
      const idx = nextIndex++;
      if (idx >= total) break;
      try {
        results[idx] = await extractTabSnippet(items[idx], {
          timeoutMs,
          signal,
          getPageInfo,
          fetchPlacesMeta,
        });
      } catch {
        results[idx] = "";
      }
      completed++;
      try {
        onProgress?.({ phase: PROGRESS_PHASE.METADATA, completed, total });
      } catch {
        // Ignore progress callback failures so metadata extraction completes cleanly.
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
};
