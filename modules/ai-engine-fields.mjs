// Zen Tab Wand - pure AI engine visibility and new-group behavior rules.
// Zero imports and zero DOM/Firefox globals so both runtime modules and Node
// tests share a single source of truth for engine-conditional UI state.

export const DEFAULT_AI_EXISTING_BEHAVIOR = "always-add";
export const DEFAULT_AI_NEW_GROUP_BEHAVIOR = "auto-add";
export const TRANSIENT_AI_BEHAVIOR = "transient";
const FRESH_CATEGORIES_BEHAVIOR = "fresh-categories";
export const BRAINSTORM_BEHAVIOR = "brainstorm";
export const BRAINSTORM_REVIEW_POLICY = BRAINSTORM_BEHAVIOR;
export const IDENTIFY_ONLY_BEHAVIOR = "identify-only";

export const CUSTOM_THINKING = Object.freeze({
  OFF: "off",
  ENABLED: "thinking",
  FINAL_PASS: "final",
  RECONCILE: "reconcile",
});

export const CUSTOM_GROUP_NAMES = Object.freeze({
  PER_BATCH: "per-batch",
  SHARED: "shared",
});

export const AI_TITLE_LEARNING_MODES = Object.freeze({
  OFF: "off",
  SIMPLE: "review-save-simple",
  COMPLEX: "review-save-complex",
});

export const AI_INTENT_PRESETS = Object.freeze({
  REVIEW_LEARN: "review-learn",
  SORT_ONCE: "sort-once",
  FRESH_REBUILD: "fresh-rebuild",
  CUSTOM: "custom",
  BRAINSTORM: BRAINSTORM_BEHAVIOR,
});

export const AI_NEW_GROUP_OPTIONS = {
  local: new Set([
    DEFAULT_AI_NEW_GROUP_BEHAVIOR,
    TRANSIENT_AI_BEHAVIOR,
    FRESH_CATEGORIES_BEHAVIOR,
    IDENTIFY_ONLY_BEHAVIOR,
  ]),
  ollama: new Set([
    DEFAULT_AI_NEW_GROUP_BEHAVIOR,
    TRANSIENT_AI_BEHAVIOR,
    "prompt",
    FRESH_CATEGORIES_BEHAVIOR,
    IDENTIFY_ONLY_BEHAVIOR,
    BRAINSTORM_BEHAVIOR,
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
    ollamaBatchSize: isOllama,
    ollamaSharedNames: isOllama,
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

const LOCAL_WAND_SUMMARIES = {
  [IDENTIFY_ONLY_BEHAVIOR]:
    "Auto-Tidy skips saved rules. Built-in AI proposes fresh groups for all eligible tabs and opens a preview before rearranging; no rules are saved.",
  [FRESH_CATEGORIES_BEHAVIOR]:
    "Auto-Tidy skips saved rules. Built-in AI immediately re-sorts all eligible tabs into fresh groups and dissolves empty ones; no rules are saved.",
  [TRANSIENT_AI_BEHAVIOR]:
    "Saved rules sort known tabs first. Built-in AI groups unmatched tabs for this run only and never modifies saved rules.",
  [DEFAULT_AI_NEW_GROUP_BEHAVIOR]:
    "Saved rules sort known tabs first. Built-in AI moves existing matches silently (saving their sites) and opens a preview when creating brand-new groups.",
};

const TITLE_LEARNING_SUFFIXES = {
  [AI_TITLE_LEARNING_MODES.SIMPLE]: " It also suggests title keywords from tab titles.",
  [AI_TITLE_LEARNING_MODES.COMPLEX]:
    " It also suggests title keywords using page titles and descriptions your browser already has.",
};

/**
 * Derive the active Proposal B intent preset from stored engine and behavior
 * settings. When `customForced` is true the picker stays in "custom" even if
 * the underlying prefs match a preset card.
 */
export const detectAIIntentPreset = ({
  engine,
  newGroupBehavior,
  existingBehavior,
  customForced = false,
} = {}) => {
  if (customForced) return AI_INTENT_PRESETS.CUSTOM;
  const ng = getEffectiveNewGroupBehavior(engine, newGroupBehavior);
  if (engine === "ollama" && ng === BRAINSTORM_BEHAVIOR) return AI_INTENT_PRESETS.BRAINSTORM;
  if (ng === FRESH_CATEGORIES_BEHAVIOR || ng === IDENTIFY_ONLY_BEHAVIOR) {
    return AI_INTENT_PRESETS.FRESH_REBUILD;
  }
  if (
    ng === DEFAULT_AI_NEW_GROUP_BEHAVIOR &&
    (engine === "local" || existingBehavior === DEFAULT_AI_EXISTING_BEHAVIOR)
  ) {
    return AI_INTENT_PRESETS.REVIEW_LEARN;
  }
  if (
    ng === TRANSIENT_AI_BEHAVIOR &&
    (engine === "local" || existingBehavior === TRANSIENT_AI_BEHAVIOR)
  ) {
    return AI_INTENT_PRESETS.SORT_ONCE;
  }
  return AI_INTENT_PRESETS.CUSTOM;
};

/**
 * Compute the pure pref patch for selecting a Proposal B intent preset.
 * Callers apply the returned fields inside a re-entrancy guard; `existingBehavior`
 * is only emitted for Ollama because Local derives it from `newGroupBehavior`.
 */
export const applyAIIntentPreset = (
  preset,
  { engine, lastRebuildPreview = true } = {},
) => {
  switch (preset) {
    case AI_INTENT_PRESETS.REVIEW_LEARN:
      return {
        customForced: false,
        newGroupBehavior: DEFAULT_AI_NEW_GROUP_BEHAVIOR,
        ...(engine === "ollama" ? { existingBehavior: DEFAULT_AI_EXISTING_BEHAVIOR } : {}),
      };
    case AI_INTENT_PRESETS.SORT_ONCE:
      return {
        customForced: false,
        newGroupBehavior: TRANSIENT_AI_BEHAVIOR,
        ...(engine === "ollama" ? { existingBehavior: TRANSIENT_AI_BEHAVIOR } : {}),
      };
    case AI_INTENT_PRESETS.FRESH_REBUILD:
      return {
        customForced: false,
        newGroupBehavior: lastRebuildPreview ? IDENTIFY_ONLY_BEHAVIOR : FRESH_CATEGORIES_BEHAVIOR,
      };
    case AI_INTENT_PRESETS.BRAINSTORM:
      return engine === "ollama" ? { customForced: false, newGroupBehavior: BRAINSTORM_BEHAVIOR } : {};
    case AI_INTENT_PRESETS.CUSTOM:
    default:
      return { customForced: true };
  }
};

/**
 * Return the pause explanation when Ollama title learning is temporarily inactive
 * for the current mode, or `null` when title learning can run or engine is not
 * Ollama. Never mutates the stored title-learning preference.
 */
export const getTitleLearningPauseReason = ({
  engine,
  newGroupBehavior,
  existingBehavior,
} = {}) => {
  if (engine !== "ollama") return null;
  const ng = getEffectiveNewGroupBehavior(engine, newGroupBehavior);
  if (ng === BRAINSTORM_BEHAVIOR) return "Brainstorm pauses keyword learning. Your choice stays saved.";
  if (ng === FRESH_CATEGORIES_BEHAVIOR || ng === IDENTIFY_ONLY_BEHAVIOR) {
    return "Not used in Auto-Tidy mode, which skips saved rules. Your choice stays saved.";
  }
  if (ng === "prompt") {
    return "Not used with Zen's group editor, which shows no preview. Your choice is saved.";
  }
  if (ng === TRANSIENT_AI_BEHAVIOR && existingBehavior === TRANSIENT_AI_BEHAVIOR) {
    return "Not used in Sort once mode, which saves nothing. Your choice stays saved.";
  }
  return null;
};

/**
 * Build the live Proposal B summary readout for the active AI configuration.
 * Normalizes falsy/"" engine values to "off", coerces Local "prompt" to
 * "auto-add", appends the title-learning suffix only when Ollama is not paused,
 * and returns `note` when a saved title-learning choice is paused.
 */
export const getWandSummary = ({
  engine,
  newGroupBehavior,
  existingBehavior,
  titleLearning,
} = {}) => {
  const normalizedEngine = engine === "local" || engine === "ollama" ? engine : "off";
  if (normalizedEngine === "off") {
    return {
      sentence:
        "Saved Group Rules sort matching tabs instantly. Unmatched tabs stay where they are and no AI runs.",
      note: null,
    };
  }

  if (normalizedEngine === "local") {
    const ng = getEffectiveNewGroupBehavior("local", newGroupBehavior);
    return {
      sentence: LOCAL_WAND_SUMMARIES[ng] || LOCAL_WAND_SUMMARIES[DEFAULT_AI_NEW_GROUP_BEHAVIOR],
      note: null,
    };
  }

  const ng = getEffectiveNewGroupBehavior("ollama", newGroupBehavior);
  const paused = getTitleLearningPauseReason({
    engine: "ollama",
    newGroupBehavior: ng,
    existingBehavior,
  });
  const note =
    paused && titleLearning && titleLearning !== AI_TITLE_LEARNING_MODES.OFF
      ? `Note: ${paused}`
      : null;
  const tlSuffix =
    !paused && Object.prototype.hasOwnProperty.call(TITLE_LEARNING_SUFFIXES, titleLearning)
      ? TITLE_LEARNING_SUFFIXES[titleLearning]
      : "";

  if (ng === BRAINSTORM_BEHAVIOR) {
    return {
      sentence: "Brainstorm takes a slower, closer look at all your tabs, then shows a plan. Nothing moves until you click Apply.",
      note: "Saving rules is optional. Needs a model that supports Thinking.",
    };
  }
  if (ng === IDENTIFY_ONLY_BEHAVIOR) {
    return {
      sentence:
        "Auto-Tidy skips saved rules. Ollama proposes fresh groups for all eligible tabs and opens a preview before rearranging; no rules are saved.",
      note,
    };
  }
  if (ng === FRESH_CATEGORIES_BEHAVIOR) {
    return {
      sentence:
        "Auto-Tidy skips saved rules. Ollama immediately re-sorts all eligible tabs into fresh groups and dissolves empty ones; no rules are saved.",
      note,
    };
  }
  if (ng === "prompt") {
    return {
      sentence:
        "Saved rules sort known tabs first. Ollama creates each new group and opens Zen's edit dialog; sites are not saved without your review.",
      note,
    };
  }
  if (ng === TRANSIENT_AI_BEHAVIOR && existingBehavior === TRANSIENT_AI_BEHAVIOR) {
    return {
      sentence:
        "Saved rules sort known tabs first. Ollama groups unmatched tabs for this run only with no preview and no saved rule changes.",
      note,
    };
  }
  if (ng === TRANSIENT_AI_BEHAVIOR && existingBehavior === DEFAULT_AI_EXISTING_BEHAVIOR) {
    return {
      sentence:
        "Saved rules sort known tabs first. Ollama opens a preview to approve saving sites for existing matches; brand-new groups stay temporary." +
        tlSuffix,
      note: null,
    };
  }
  if (ng === DEFAULT_AI_NEW_GROUP_BEHAVIOR && existingBehavior === TRANSIENT_AI_BEHAVIOR) {
    return {
      sentence:
        "Saved rules sort known tabs first. Ollama moves existing matches once without saving sites and opens a preview to approve new groups." +
        tlSuffix,
      note: null,
    };
  }
  return {
    sentence:
      "Your rules sort first. The AI then suggests groups for the rest, and you approve them before those tabs move." +
      tlSuffix,
    note: null,
  };
};
