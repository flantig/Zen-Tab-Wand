// Zen Tab Wand - pure AI engine visibility and new-group behavior rules.
// Zero imports and zero DOM/Firefox globals so both runtime modules and Node
// tests share a single source of truth for engine-conditional UI state.

export const DEFAULT_AI_EXISTING_BEHAVIOR = "always-add";
export const DEFAULT_AI_NEW_GROUP_BEHAVIOR = "auto-add";
export const TRANSIENT_AI_BEHAVIOR = "transient";

export const AI_NEW_GROUP_OPTIONS = {
  local: new Set([DEFAULT_AI_NEW_GROUP_BEHAVIOR, TRANSIENT_AI_BEHAVIOR, "fresh-categories"]),
  ollama: new Set([
    DEFAULT_AI_NEW_GROUP_BEHAVIOR,
    TRANSIENT_AI_BEHAVIOR,
    "prompt",
    "fresh-categories",
    "identify-only",
  ]),
};

/**
 * Look up the allowed new-group behavior values for `engine`.
 * Uses an own-property check so prototype keys like "toString" or
 * "__proto__" return null instead of inherited values.
 */
export const getAllowedNewGroupOptions = (engine) => {
  if (!Object.prototype.hasOwnProperty.call(AI_NEW_GROUP_OPTIONS, engine)) {
    return null;
  }
  return AI_NEW_GROUP_OPTIONS[engine];
};

/**
 * Return the effective new-group behavior for `engine` without mutating prefs.
 * Trims string input, defaults empty values to DEFAULT_AI_NEW_GROUP_BEHAVIOR,
 * and falls back to the Ollama option set when `engine` is "off" or unknown so
 * valid Ollama-only choices stay preserved across engine toggles.
 */
export const getEffectiveNewGroupBehavior = (engine, storedBehavior) => {
  const trimmed = typeof storedBehavior === "string"
    ? storedBehavior.trim()
    : "";
  const candidate = trimmed || DEFAULT_AI_NEW_GROUP_BEHAVIOR;
  const allowed = getAllowedNewGroupOptions(engine) ?? AI_NEW_GROUP_OPTIONS.ollama;
  return allowed.has(candidate) ? candidate : DEFAULT_AI_NEW_GROUP_BEHAVIOR;
};

/**
 * Compute boolean visibility flags (`true` means visible) for every
 * engine-conditional preferences row. Unknown engine values behave like "off"
 * and hide all conditional rows; `localBatchSize` is only shown for "local".
 */
export const getAIEngineFieldVisibility = (engine) => {
  const isOllama = engine === "ollama";
  const isLocal = engine === "local";
  const isLocalOrOllama = isLocal || isOllama;
  return {
    titleLearning: isOllama,
    existingBehavior: isOllama,
    newGroupBehavior: isLocalOrOllama,
    ollamaHost: isOllama,
    ollamaModel: isOllama,
    ollamaWarmup: isOllama,
    localBatchSize: isLocal,
  };
};

/**
 * Toggle `.zao-pref-hidden` on each present element in `rows` according to
 * `getAIEngineFieldVisibility(engine)` and return the computed visibility map.
 * Missing row keys or null elements are silently skipped.
 */
export const applyAIEngineFieldVisibility = (rows, engine) => {
  const visibility = getAIEngineFieldVisibility(engine);
  for (const [key, visible] of Object.entries(visibility)) {
    const row = rows?.[key];
    if (row) {
      row.classList.toggle("zao-pref-hidden", !visible);
    }
  }
  return visibility;
};
