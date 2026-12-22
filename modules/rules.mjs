// Zen Tab Wand — rules data layer.
// Reads/writes the rules JSON pref, validates rules.json file contents, and exposes
// the precedence chain (pref > file > built-in defaults).

import {
  CONFIG,
  DEFAULT_GRADIENT_STYLE,
  DEFAULT_PROGRESS_COLOR,
  DEFAULT_PROGRESS_STYLE,
  DEFAULT_RULES,
  FALLBACK_GRADIENT_STYLE,
  GRADIENT_STYLE_KEYS,
  LOG,
  MATCH_MODE,
  PROGRESS_COLOR_PREF,
  PROGRESS_FILL_BY_TABS_PREF,
  PROGRESS_STYLE_PREF,
  ZEN_COLOR_NAMES,
  isValidHex,
  isValidProgressStyle,
} from "./config.mjs";
import {
  AI_TITLE_LEARNING_MODES,
  CUSTOM_GROUP_NAMES,
  CUSTOM_THINKING,
  DEFAULT_AI_EXISTING_BEHAVIOR,
  DEFAULT_AI_NEW_GROUP_BEHAVIOR,
  TRANSIENT_AI_BEHAVIOR,
  getEffectiveNewGroupBehavior,
} from "./ai-engine-fields.mjs";

const cleanStringList = (value) =>
  Array.isArray(value)
    ? value.map((d) => String(d).trim()).filter((d) => d.length > 0)
    : [];

const keepColor = (value) => {
  if (typeof value !== "string") return null;
  const c = value.trim();
  return ZEN_COLOR_NAMES.has(c) || isValidHex(c) ? c : null;
};

// Drops matchOrder entries whose value no longer exists in domains/titleTerms
// (stale pills) and dedupes. Returns undefined (not []) so cleanRule can omit
// the field entirely for rules that never used it.
const cleanMatchOrder = (value, domains, titleTerms) => {
  if (!Array.isArray(value)) return undefined;
  const domainSet = new Set(domains);
  const titleSet = new Set(titleTerms);
  const seen = new Set();
  const out = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const type = entry.type;
    const val = entry.value;
    if (type !== "domain" && type !== "title") continue;
    if (typeof val !== "string") continue;
    const set = type === "domain" ? domainSet : titleSet;
    if (!set.has(val)) continue;
    const key = `${type}\x00${val}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ type, value: val });
  }
  return out.length > 0 ? out : undefined;
};

const cleanRule = (r) => {
  const out = {
    name: typeof r?.name === "string" ? r.name.trim() : "",
    domains: cleanStringList(r?.domains),
    titleTerms: cleanStringList(r?.titleTerms),
  };
  const color = keepColor(r?.color);
  let color2 = keepColor(r?.color2);
  let color3 = keepColor(r?.color3);
  if (!color2 && color3) {
    color2 = color3;
    color3 = null;
  }
  if (color) out.color = color;
  if (color2) out.color2 = color2;
  if (color3) out.color3 = color3;
  if (typeof r?.icon === "string") {
    const icon = r.icon.trim();
    if (icon) out.icon = icon.startsWith("custom:") ? icon.slice(0, 128) : icon.slice(0, 12);
  }
  // cleanRule rebuilds output from known fields only, so matchOrder must be
  // explicitly copied here or it's silently stripped on every pref read.
  if (Array.isArray(r?.matchOrder)) {
    const cleaned = cleanMatchOrder(r.matchOrder, out.domains, out.titleTerms);
    if (cleaned) out.matchOrder = cleaned;
  }
  return out;
};

// No matchOrder -> default order (domains then titleTerms), for legacy rules.
// Relocated to ordering.mjs so pure sorting tests don't pull Firefox globals.
export { getOrderedMatches } from "./ordering.mjs";

const isRunnableRule = (r) =>
  r.name.length > 0 && (r.domains.length > 0 || r.titleTerms.length > 0);

// Shared by every ingestion path (pref, file, import) so compatibility fixes
// don't drift apart between them.
export const sanitizeRules = (rules, { keepIncomplete = false } = {}) => {
  const cleaned = Array.isArray(rules) ? rules.map(cleanRule) : [];
  return keepIncomplete ? cleaned : cleaned.filter(isRunnableRule);
};

/**
 * @param {Object} [opts]
 * @param {boolean} [opts.keepIncomplete=false]
 *   When true, in-progress rules (empty name or no match terms) are included
 *   too — used by the settings widget so a blank row survives a session.
 *   loadRules() uses the default, since incomplete rules are no-ops anyway.
 */
export const readRulesPref = ({ keepIncomplete = false } = {}) => {
  try {
    const raw = Services.prefs.getStringPref(CONFIG.RULES_PREF, "");
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return sanitizeRules(parsed, { keepIncomplete });
  } catch (e) {
    console.warn(`${LOG} rules pref parse failed:`, e);
    return null;
  }
};

export const writeRulesPref = (rules) => {
  try {
    Services.prefs.setStringPref(CONFIG.RULES_PREF, JSON.stringify(rules));
  } catch (e) {
    console.error(`${LOG} failed to write rules pref:`, e);
  }
};

// Skip-domain list: hostnames or `*.host` patterns the tidy click never touches
// (see click-handler.mjs — matching tabs are ejected and parked at the top before Pass 1).
export const readSkipDomainsPref = () => {
  try {
    const raw = Services.prefs.getStringPref(CONFIG.SKIP_DOMAINS_PREF, "");
    if (!raw.trim()) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((d) => String(d).trim()).filter((d) => d.length > 0);
  } catch (e) {
    console.warn(`${LOG} skip-domains pref parse failed:`, e);
    return [];
  }
};

export const writeSkipDomainsPref = (domains) => {
  try {
    Services.prefs.setStringPref(CONFIG.SKIP_DOMAINS_PREF, JSON.stringify(domains));
  } catch (e) {
    console.error(`${LOG} failed to write skip-domains pref:`, e);
  }
};

// Zen's session manager doesn't persist tab-group `collapsed` state across
// restarts, so we track it ourselves and re-apply on TabGroupCreate.
export const readCollapsedGroupsPref = () => {
  try {
    const raw = Services.prefs.getStringPref(CONFIG.COLLAPSED_GROUPS_PREF, "");
    if (!raw.trim()) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr.filter((s) => typeof s === "string") : []);
  } catch (e) {
    console.warn(`${LOG} collapsed-groups pref parse failed:`, e);
    return new Set();
  }
};

export const writeCollapsedGroupsPref = (labels) => {
  try {
    const arr = Array.from(labels);
    Services.prefs.setStringPref(CONFIG.COLLAPSED_GROUPS_PREF, JSON.stringify(arr));
  } catch (e) {
    console.error(`${LOG} failed to write collapsed-groups pref:`, e);
  }
};

// Validate the structure of a rules.json file payload. Throws on bad input.
export const validateRules = (data) => {
  if (!data || !Array.isArray(data.rules)) {
    throw new Error("rules.json must have a top-level 'rules' array");
  }
  for (const [i, rule] of data.rules.entries()) {
    if (!rule || typeof rule.name !== "string" || !rule.name.trim()) {
      throw new Error(`rule[${i}] missing or empty 'name'`);
    }
    const hasDomains = Array.isArray(rule.domains);
    const hasTitles = Array.isArray(rule.titleTerms);
    if (hasDomains && rule.domains.some((d) => typeof d !== "string")) {
      throw new Error(`rule[${i}] '${rule.name}': 'domains' must be a string array`);
    }
    if (hasTitles && rule.titleTerms.some((d) => typeof d !== "string")) {
      throw new Error(`rule[${i}] '${rule.name}': 'titleTerms' must be a string array`);
    }
    if (!hasDomains && !hasTitles) {
      throw new Error(`rule[${i}] '${rule.name}': needs 'domains' or 'titleTerms'`);
    }
  }
  return sanitizeRules(data.rules);
};

const loadRulesFromFile = async () => {
  // Cache-busts Gecko's chrome:// fetch cache so rules.json edits are picked
  // up without restarting Zen.
  const url = `${CONFIG.RULES_URL}?t=${Date.now()}`;
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return validateRules(await res.json());
};

// Priority: settings widget pref > rules.json file > hardcoded defaults.
export const loadRules = async () => {
  const prefRules = readRulesPref();
  if (prefRules && prefRules.length > 0) {
    console.log(`${LOG} loaded ${prefRules.length} rule(s) from settings widget`);
    return prefRules;
  }
  try {
    const fileRules = await loadRulesFromFile();
    console.log(`${LOG} loaded ${fileRules.length} rule(s) from rules.json (settings unset)`);
    return fileRules;
  } catch (e) {
    console.warn(`${LOG} rules.json load failed (${e.message}) — using built-in defaults`);
    return DEFAULT_RULES;
  }
};

export const isMinimalStyle = () => {
  try {
    return Services.prefs.getBoolPref(CONFIG.MINIMAL_STYLE_PREF, false);
  } catch {
    return false;
  }
};

// When ON, ejects tabs from a rule-named group if their hostname isn't in that
// rule's domains[]. Off by default to preserve legacy behavior (Pass 1 only moves matches).
export const isStrictRulesEnforced = () => {
  try {
    return Services.prefs.getBoolPref(CONFIG.STRICT_RULES_PREF, false);
  } catch {
    return false;
  }
};

const readBoolPref = (pref, fallback) => {
  try {
    return Services.prefs.getBoolPref(pref, fallback);
  } catch {
    return fallback;
  }
};

/** Whether a sort may move tabs out of groups with no saved rule. Off by default for both kinds of sort. */
export const isBreakUpUnruledEnabled = (aiOn) =>
  readBoolPref(aiOn ? CONFIG.BREAK_UP_AI_ON_PREF : CONFIG.BREAK_UP_AI_OFF_PREF, false);

export const isKeepCollapsedEnabled = () => readBoolPref(CONFIG.KEEP_COLLAPSED_PREF, true);

// Default true so rule row order and dragged pill order take effect out of the
// box even before the user opens Sine's settings dialog.
export const isRuleOrderSortEnabled = () => {
  try {
    return Services.prefs.getBoolPref(CONFIG.SORT_BY_RULE_ORDER_PREF, true);
  } catch {
    return true;
  }
};

export const getMatchMode = () => {
  try {
    const mode = Services.prefs.getStringPref(CONFIG.MATCH_MODE_PREF, MATCH_MODE.URL_THEN_TITLE);
    if (
      mode === MATCH_MODE.URL_ONLY ||
      mode === MATCH_MODE.TITLE_ONLY ||
      mode === MATCH_MODE.URL_THEN_TITLE ||
      mode === "title-then-url"
    ) {
      return mode;
    }
  } catch {}
  return MATCH_MODE.URL_THEN_TITLE;
};

export const getGradientStyle = () => {
  try {
    const style = Services.prefs.getStringPref(CONFIG.GRADIENT_STYLE_PREF, DEFAULT_GRADIENT_STYLE);
    if (GRADIENT_STYLE_KEYS.includes(style)) return style;
  } catch {}
  return DEFAULT_GRADIENT_STYLE;
};

/**
 * One-shot migration keeping existing multi-stop users on "left-right" when
 * the default gradient style flips to "none". Handles both unset prefs and
 * Sine pre-writing "none" as a user pref before startup migration runs.
 * Returns true when the gradient-style pref was upgraded to "left-right".
 */
export const migrateGradientStylePref = () => {
  try {
    if (Services.prefs.getBoolPref(CONFIG.GRADIENT_STYLE_MIGRATED_PREF, false)) {
      return false;
    }
    const hasUserVal = Services.prefs.prefHasUserValue(CONFIG.GRADIENT_STYLE_PREF);
    const cur = hasUserVal
      ? Services.prefs.getStringPref(CONFIG.GRADIENT_STYLE_PREF, "")
      : "";
    if (hasUserVal && cur !== "" && cur !== "none") {
      Services.prefs.setBoolPref(CONFIG.GRADIENT_STYLE_MIGRATED_PREF, true);
      return false;
    }
    const hasMultiStop = (readRulesPref({ keepIncomplete: true }) || []).some((r) =>
      Boolean(r?.color2 || r?.color3),
    );
    if (hasMultiStop) {
      Services.prefs.setStringPref(CONFIG.GRADIENT_STYLE_PREF, FALLBACK_GRADIENT_STYLE);
    }
    Services.prefs.setBoolPref(CONFIG.GRADIENT_STYLE_MIGRATED_PREF, true);
    return hasMultiStop;
  } catch (e) {
    console.warn(`${LOG} gradient style migration failed:`, e);
    return false;
  }
};

/**
 * Read the selected sidebar progress indicator style from prefs.
 * Checks own keys of `PROGRESS_STYLES` so prototype names (e.g. "toString")
 * or unknown values fall back to `DEFAULT_PROGRESS_STYLE`.
 */
export const getProgressStyle = () => {
  try {
    const style = Services.prefs.getStringPref(PROGRESS_STYLE_PREF, DEFAULT_PROGRESS_STYLE);
    if (isValidProgressStyle(style)) return style;
  } catch {}
  return DEFAULT_PROGRESS_STYLE;
};

/**
 * Read the sidebar progress indicator hex color from prefs.
 * Trims surrounding whitespace and validates strictly via `isValidHex`;
 * invalid or missing values fall back to `DEFAULT_PROGRESS_COLOR`.
 */
export const getProgressColor = () => {
  try {
    const value = Services.prefs.getStringPref(PROGRESS_COLOR_PREF, DEFAULT_PROGRESS_COLOR).trim();
    if (isValidHex(value)) return value;
  } catch {}
  return DEFAULT_PROGRESS_COLOR;
};

/**
 * Return whether the progress color picker row applies to `style`.
 * Normalizes unknown or missing values to `DEFAULT_PROGRESS_STYLE`, hiding
 * the color row only in `"ring"` mode where the ring follows the workspace foreground color.
 */
export const isProgressColorVisible = (style) => {
  const normalized = isValidProgressStyle(style) ? style : DEFAULT_PROGRESS_STYLE;
  return normalized !== "ring";
};

/**
 * Read whether the progress indicator fills determinately by tabs sorted.
 * Defaults to `true` when unset or on error; when `false`, AI runs use
 * continuous indeterminate animation instead.
 */
export const getProgressFillByTabs = () => {
  try {
    return Services.prefs.getBoolPref(PROGRESS_FILL_BY_TABS_PREF, true);
  } catch {
    return true;
  }
};

// Returns "off" | "local" | "ollama" — Sine's "None" option stores "" here, which maps to "off".
export const getAIEngine = () => {
  try {
    const engine = Services.prefs.getStringPref(CONFIG.AI_ENGINE_PREF, "");
    if (engine === "local" || engine === "ollama") return engine;
    return "off";
  } catch {
    return "off";
  }
};

export const getAITitleLearning = () => {
  try {
    const value = Services.prefs.getStringPref(
      CONFIG.AI_TITLE_LEARNING_PREF,
      AI_TITLE_LEARNING_MODES.OFF,
    );
    if (value === "review-save" || value === AI_TITLE_LEARNING_MODES.SIMPLE) {
      return AI_TITLE_LEARNING_MODES.SIMPLE;
    }
    if (value === AI_TITLE_LEARNING_MODES.COMPLEX) return AI_TITLE_LEARNING_MODES.COMPLEX;
    return AI_TITLE_LEARNING_MODES.OFF;
  } catch {
    return AI_TITLE_LEARNING_MODES.OFF;
  }
};

/** Read the persisted Ollama Custom selection separately from its saved controls. */
export const isOllamaCustomActive = () => {
  try {
    return Services.prefs.getStringPref(CONFIG.AI_OLLAMA_CUSTOM_ACTIVE_PREF, "") === "custom";
  } catch {
    return false;
  }
};

/** Unknown preference values use Off, including profiles predating Thinking. */
export const getOllamaCustomThinking = () => {
  try {
    const value = Services.prefs.getStringPref(CONFIG.AI_OLLAMA_CUSTOM_THINKING_PREF, CUSTOM_THINKING.OFF);
    if (Object.values(CUSTOM_THINKING).includes(value)) return value;
  } catch {}
  return CUSTOM_THINKING.OFF;
};

/** Anything but Shared, including a missing pref, names groups per batch. */
export const getOllamaCustomGroupNames = () => {
  try {
    const value = Services.prefs.getStringPref(CONFIG.AI_OLLAMA_CUSTOM_GROUP_NAMES_PREF, "");
    if (value === CUSTOM_GROUP_NAMES.SHARED) return value;
  } catch {}
  return CUSTOM_GROUP_NAMES.PER_BATCH;
};

export const getOllamaHost = () => {
  try {
    const v = Services.prefs.getStringPref(CONFIG.AI_OLLAMA_HOST_PREF, "").trim();
    return v || CONFIG.AI_OLLAMA_HOST_DEFAULT;
  } catch {
    return CONFIG.AI_OLLAMA_HOST_DEFAULT;
  }
};

export const getOllamaModel = () => {
  try {
    const v = Services.prefs.getStringPref(CONFIG.AI_OLLAMA_MODEL_PREF, "").trim();
    return v || CONFIG.AI_OLLAMA_MODEL_DEFAULT;
  } catch {
    return CONFIG.AI_OLLAMA_MODEL_DEFAULT;
  }
};

// Default true (low-latency clicks). Off saves idle VRAM, but the first click
// after Ollama's ~5min idle unload pays a cold-start cost.
export const isOllamaWarmupEnabled = () => {
  try {
    return Services.prefs.getBoolPref(CONFIG.AI_OLLAMA_WARMUP_PREF, true);
  } catch {
    return true;
  }
};

// Set when the user dismisses maybeShowLocalWarning (prefs-ui.mjs). Gates
// ollama.mjs's dedupe check from silently loading the Local embedding model
// for an Ollama-only user who's never seen that warning.
export const isLocalAIAcknowledged = () => {
  try {
    return Services.prefs.getBoolPref(CONFIG.LOCAL_ACKNOWLEDGED_PREF, false);
  } catch {
    return false;
  }
};

// Stored as a string pref (Sine's schema has no native int type); parsed and
// clamped on read so a stray about:config edit can't break the pipeline.
// Missing, non-numeric and below-1 values give `fallback`.
const readClampedIntPref = (name, fallback, min, max) => {
  try {
    const v = parseInt(Services.prefs.getStringPref(name, String(fallback)), 10);
    if (!Number.isFinite(v) || v < 1) return fallback;
    return Math.min(max, Math.max(min, v));
  } catch {
    return fallback;
  }
};

export const getLocalAIBatchSize = () =>
  readClampedIntPref(CONFIG.AI_LOCAL_BATCH_SIZE_PREF, CONFIG.AI_LOCAL_BATCH_SIZE_DEFAULT, 1, 200);

// Group names each later Ollama batch is told about, 10 to 500.
export const getOllamaSharedNamesLimit = () =>
  readClampedIntPref(CONFIG.AI_OLLAMA_SHARED_NAMES_LIMIT_PREF, CONFIG.AI_OLLAMA_SHARED_NAMES_LIMIT_DEFAULT, 10, 500);

/**
 * Read the Ollama batch size pref (tabs per classification request). Accepts
 * any positive safe integer with no upper clamp; missing or invalid values
 * (zero, negative, fractional, non-numeric) fall back to the default of 50.
 */
export const getOllamaBatchSize = () => {
  try {
    const raw = Services.prefs.getStringPref(
      CONFIG.AI_OLLAMA_BATCH_SIZE_PREF,
      String(CONFIG.AI_OLLAMA_BATCH_SIZE_DEFAULT),
    );
    const v = Number(String(raw).trim());
    return Number.isSafeInteger(v) && v >= 1 ? v : CONFIG.AI_OLLAMA_BATCH_SIZE_DEFAULT;
  } catch {
    return CONFIG.AI_OLLAMA_BATCH_SIZE_DEFAULT;
  }
};

// "always-add" appends the tab's hostname to the matched rule (default);
// "transient" moves the tab without touching the rule. The Local engine hides
// this row in settings and derives the answer from new-group-behavior instead
// (auto-add -> always-add, else transient).
export const getAIExistingBehavior = () => {
  try {
    if (getAIEngine() === "local") {
      return getAINewGroupBehavior() === DEFAULT_AI_NEW_GROUP_BEHAVIOR
        ? DEFAULT_AI_EXISTING_BEHAVIOR
        : TRANSIENT_AI_BEHAVIOR;
    }
    return Services.prefs.getStringPref(CONFIG.AI_EXISTING_BEHAVIOR_PREF, DEFAULT_AI_EXISTING_BEHAVIOR);
  } catch {
    return DEFAULT_AI_EXISTING_BEHAVIOR;
  }
};

/**
 * Read the effective new-group behavior for the active AI engine.
 * Applies non-destructive read-time coercion via `getEffectiveNewGroupBehavior`
 * so the Ollama-only value ("prompt") acts as "auto-add" under
 * Local while staying intact in prefs if the user switches back to Ollama.
 */
export const getAINewGroupBehavior = () => {
  try {
    const stored = Services.prefs.getStringPref(
      CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF,
      DEFAULT_AI_NEW_GROUP_BEHAVIOR,
    );
    return getEffectiveNewGroupBehavior(getAIEngine(), stored);
  } catch {
    return DEFAULT_AI_NEW_GROUP_BEHAVIOR;
  }
};
