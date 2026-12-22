// Zen Tab Wand - Proposal B AI sorting panel & one-shot engine warnings.
// Owns visibility of the 4 reparented connection/performance Sine rows once
// settings tabs are mounted and hides the 4 native mode/engine dropdown rows.

import {
  ARIA_LABEL_ATTR,
  ARIA_PRESSED_ATTR,
  CONFIG,
  DISABLED_ATTR,
  LOG,
  PREF_HIDDEN_CLASS,
  h,
} from "./config.mjs";
import {
  getAIEngine,
  getAIExistingBehavior,
  getAINewGroupBehavior,
  getAITitleLearning,
  getLocalAIBatchSize,
  getOllamaHost,
  getOllamaCustomGroupNames,
  getOllamaCustomThinking,
  isOllamaCustomActive,
  getOllamaModel,
  readSkipDomainsPref,
  isOllamaWarmupEnabled,
} from "./rules.mjs";
import { makeDrawer, openWebTab, splitRowLabel } from "./prefs-tabs.mjs";
import { svgIcon } from "./svg-icons.mjs";
import { getEligibleTabs, isSkippedDomainTab } from "./tabs.mjs";
import { checkOllamaThinking, describeThinkingRequirement, normalizeOllamaHost } from "./ollama-transport.mjs";
import {
  AI_INTENT_PRESETS,
  AI_TITLE_LEARNING_MODES,
  BRAINSTORM_BEHAVIOR,
  CUSTOM_GROUP_NAMES,
  CUSTOM_THINKING,
  DEFAULT_AI_EXISTING_BEHAVIOR,
  DEFAULT_AI_NEW_GROUP_BEHAVIOR,
  TRANSIENT_AI_BEHAVIOR,
  applyAIIntentPreset,
  detectAIIntentPreset,
  getEffectiveNewGroupBehavior,
  getTitleLearningPauseReason,
  getWandSummary,
  IDENTIFY_ONLY_BEHAVIOR,
} from "./ai-engine-fields.mjs";

const PREF_CHANGED_TOPIC = "nsPref:changed";
const COUNTDOWN_SECONDS = 3;
const REBUILD_MODES = new Set([IDENTIFY_ONLY_BEHAVIOR, "fresh-categories"]);
const UNMATCHED_MODES = new Set([
  DEFAULT_AI_NEW_GROUP_BEHAVIOR,
  TRANSIENT_AI_BEHAVIOR,
  "prompt",
]);

const ENGINE_OPTIONS = [
  ["off", "Off", "Uses your saved Group Rules only. Instant, no AI."],
  [
    "local",
    "Built-in AI",
    "Private on-device Firefox model. Fast for everyday matching; simpler group names.",
  ],
  [
    "ollama",
    "Ollama",
    "Uses an AI model you run with Ollama. Best group names. Ollama must be running.",
  ],
];

const ENGINE_SUBTITLES = new Map(ENGINE_OPTIONS.map(([id, , sub]) => [id, sub]));

const OFF_STATE_TEXT =
  "AI sorting is turned off. Only the Group Rules table above moves tabs. Pick Built-in AI or Ollama above to organize unmatched tabs.";

const REPO_URL = "https://github.com/flantig/Zen-Tab-Wand";
const LLM_GUIDE_URL = "https://pelicanhouse.cc/zen-tab-wand/manual/llm-settings";

const DRAWER_TIP_TEXT =
  "Speed depends on your computer and model. Brainstorm can take several minutes. If it never finishes, see the";

const INTENT_CARDS = [
  {
    id: AI_INTENT_PRESETS.REVIEW_LEARN,
    title: "Review & Learn",
    icon: "memo",
    desc: (engine) =>
      engine === "local"
        ? "Moves existing rule matches silently; opens a preview when inventing new groups."
        : "Preview AI suggestions and save kept groups and sites as reusable rules.",
  },
  {
    id: AI_INTENT_PRESETS.SORT_ONCE,
    title: "Sort Once",
    icon: "one",
    desc: () =>
      "Group unmatched tabs for this run only. Never adds or modifies saved rules.",
  },
  {
    id: AI_INTENT_PRESETS.FRESH_REBUILD,
    title: "Auto-Tidy",
    icon: "broom",
    desc: () =>
      "Like Arc's Tidy: ignores saved rules and re-sorts every tab into fresh groups.",
  },
  {
    id: AI_INTENT_PRESETS.BRAINSTORM,
    title: "Brainstorm",
    icon: "brain",
    desc: () => "A thorough one-off sort of all your tabs. Takes a while.",
  },
  {
    id: AI_INTENT_PRESETS.CUSTOM,
    title: "Custom",
    icon: "wrench",
    desc: () =>
      "Choose each option yourself.",
  },
];

const SCOPE_OPTIONS = [
  ["unmatched", "Only unmatched tabs"],
  ["rebuild", "Auto-Tidy all tabs"],
];

const EXISTING_OPTIONS = [
  [DEFAULT_AI_EXISTING_BEHAVIOR, "Review & save site"],
  [TRANSIENT_AI_BEHAVIOR, "Move once"],
];

const NEW_GROUP_OPTIONS = [
  [DEFAULT_AI_NEW_GROUP_BEHAVIOR, "Review & save rule"],
  [TRANSIENT_AI_BEHAVIOR, "Group once"],
  ["prompt", "Zen edit dialog"],
];

const TITLE_LEARNING_OPTIONS = [
  [AI_TITLE_LEARNING_MODES.OFF, "Off"],
  [AI_TITLE_LEARNING_MODES.SIMPLE, "Titles only"],
  [AI_TITLE_LEARNING_MODES.COMPLEX, "Titles + page descriptions"],
];

const TITLE_LEARNING_CAPTIONS = {
  [AI_TITLE_LEARNING_MODES.OFF]: "Does not suggest title keywords.",
  [AI_TITLE_LEARNING_MODES.SIMPLE]:
    "Suggests keywords from words repeated in tab titles. You review them in the preview.",
  [AI_TITLE_LEARNING_MODES.COMPLEX]:
    "Uses page details your browser already has. Nothing is downloaded and sleeping tabs stay asleep.",
};

const HIDDEN_AI_PREFS = [
  CONFIG.AI_ENGINE_PREF,
  CONFIG.AI_TITLE_LEARNING_PREF,
  CONFIG.AI_EXISTING_BEHAVIOR_PREF,
  CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF,
  CONFIG.AI_OLLAMA_CUSTOM_GROUP_NAMES_PREF,
];

const DRAWER_OLLAMA_PREFS = [
  CONFIG.AI_OLLAMA_HOST_PREF,
  CONFIG.AI_OLLAMA_MODEL_PREF,
  CONFIG.AI_OLLAMA_WARMUP_PREF,
  CONFIG.AI_OLLAMA_BATCH_SIZE_PREF,
  CONFIG.AI_OLLAMA_SHARED_NAMES_LIMIT_PREF,
];

const DRAWER_LOCAL_PREFS = [CONFIG.AI_LOCAL_BATCH_SIZE_PREF];

const AI_OBSERVED_PREFS = [
  ...HIDDEN_AI_PREFS,
  ...DRAWER_OLLAMA_PREFS,
  ...DRAWER_LOCAL_PREFS,
  CONFIG.SKIP_DOMAINS_PREF,
  CONFIG.AI_OLLAMA_CUSTOM_ACTIVE_PREF,
  CONFIG.AI_OLLAMA_CUSTOM_THINKING_PREF,
];

// Custom stays active only while a choice the sort run reads differs from its default.
const customActiveValue = (
  thinking = getOllamaCustomThinking(),
  groupNames = getOllamaCustomGroupNames(),
) => (thinking !== CUSTOM_THINKING.OFF || groupNames === CUSTOM_GROUP_NAMES.SHARED
  ? AI_INTENT_PRESETS.CUSTOM
  : "");

let aiPrefObserver = null;
let isWritingPrefs = false;
const activeSyncListeners = new Set();

const setText = (el, next) => {
  const text = String(next ?? "");
  if (el && el.textContent !== text) {
    el.textContent = text;
  }
};

const readStringPref = (prefName, fallback = "") => {
  try {
    return Services.prefs.getStringPref(prefName, fallback);
  } catch {
    return fallback;
  }
};

const writePrefsBatch = (writes, afterWrite) => {
  isWritingPrefs = true;
  try {
    for (const [prefName, value] of writes) {
      try {
        Services.prefs.setStringPref(prefName, value);
      } catch (e) {
        console.warn(`${LOG} failed to set ${prefName}:`, e);
      }
    }
  } finally {
    isWritingPrefs = false;
    afterWrite?.();
  }
};

const ensureAIPrefObserver = () => {
  if (aiPrefObserver) return;
  aiPrefObserver = {
    observe(_subject, topic, data) {
      if (isWritingPrefs || topic !== PREF_CHANGED_TOPIC) return;
      if (!AI_OBSERVED_PREFS.includes(data)) return;
      for (const listener of [...activeSyncListeners]) {
        if (!listener.panel?.isConnected) {
          listener.panel._zaoDispose();
          continue;
        }
        listener.sync();
      }
    },
  };
  for (const prefName of AI_OBSERVED_PREFS) {
    Services.prefs.addObserver(prefName, aiPrefObserver);
  }
};

/**
 * Disconnect the shared AI panel pref observer and clear active panel sync
 * listeners so closed settings dialogs never leak `Services.prefs` observers.
 */
export const teardownAIPanelObserver = () => {
  activeSyncListeners.clear();
  if (!aiPrefObserver) return;
  for (const prefName of AI_OBSERVED_PREFS) {
    try {
      Services.prefs.removeObserver(prefName, aiPrefObserver);
    } catch {}
  }
  aiPrefObserver = null;
};

// First-time AI engine warning modals.
// Each engine (Local, Ollama) has its own one-shot warning recorded in a
// per-engine pref so neither modal re-fires on settings reopen. The confirm
// button stays disabled for 3 seconds with a live countdown.
const showAckModal = ({ ackPref, contentNodes, logTag }) => {
  let alreadyAck = false;
  try {
    alreadyAck = Services.prefs.getBoolPref(ackPref, false);
  } catch {}
  if (alreadyAck) return;
  if (document.querySelector(".zao-warning-dialog[open]")) return;

  const modal = h("dialog", { class: "zao-warning-dialog" });
  for (const n of contentNodes) modal.appendChild(n);

  const actions = h("div", { class: "zao-warning-actions" });
  const btn = h("button", { class: "zao-warning-confirm" });
  btn.type = "button";
  btn.setAttribute(DISABLED_ATTR, "true");
  let remaining = COUNTDOWN_SECONDS;
  const updateLabel = () => {
    btn.textContent = remaining > 0 ? `${remaining}  I Understand` : "I Understand";
  };
  updateLabel();
  const tick = setInterval(() => {
    remaining--;
    if (remaining <= 0) {
      clearInterval(tick);
      btn.removeAttribute(DISABLED_ATTR);
    }
    updateLabel();
  }, 1000);

  btn.addEventListener("click", () => {
    if (btn.hasAttribute(DISABLED_ATTR)) return;
    try {
      Services.prefs.setBoolPref(ackPref, true);
    } catch (e) {
      console.warn(`${LOG} failed to set ${ackPref}:`, e);
    }
    try {
      modal.close();
    } catch {}
    modal.remove();
  });
  // Stop countdown if dismissed via Escape or external close.
  modal.addEventListener("close", () => {
    clearInterval(tick);
  });

  actions.appendChild(btn);
  modal.appendChild(actions);
  // Mount at documentElement top level rather than nested inside Sine's dialog.
  document.documentElement.appendChild(modal);
  try {
    modal.showModal();
  } catch (e) {
    console.warn(`${LOG} [${logTag}] showModal() failed - falling back to confirm():`, e);
    modal.remove();
  }
};

const makeExternalLink = (text, href) => {
  const link = h("a", { class: "zao-warning-link", text });
  link.href = href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.addEventListener("click", (event) => {
    event.preventDefault();
    openWebTab(href);
  });
  return link;
};

const makeWarningLink = () => makeExternalLink("See the model guide", LLM_GUIDE_URL);

// Last row of the "Connection & model" drawer.
const makeDrawerTip = () => {
  const row = h("div", { class: "zao-gi is-stack zao-ai-drawer-tip" });
  const caption = h("p", { class: "zao-ai-caption", text: `${DRAWER_TIP_TEXT} ` });
  caption.appendChild(makeExternalLink("LLM settings guide", LLM_GUIDE_URL));
  row.appendChild(caption);
  return row;
};

const makeWarningItem = (lead, body, trailingNodes = []) => {
  const li = h("li");
  li.appendChild(h("strong", { text: lead }));
  if (body) li.appendChild(document.createTextNode(body));
  for (const node of trailingNodes) li.appendChild(node);
  return li;
};

const maybeShowOllamaWarning = () => {
  const title = h("h3", {
    class: "zao-warning-title",
    text: "Heads up: Ollama runs on your machine",
  });
  const lead = h("p", { class: "zao-warning-lead" });
  lead.appendChild(document.createTextNode("Ollama uses your computer's "));
  lead.appendChild(h("strong", { text: "RAM and VRAM" }));
  lead.appendChild(document.createTextNode(" to run AI models."));

  const list = h("ul", { class: "zao-warning-list" });
  list.appendChild(
    makeWarningItem(
      "Risk: ",
      "a model too big for your hardware can slow or crash your system.",
    ),
  );
  list.appendChild(
    makeWarningItem("Safe default: ", "qwen2.5:1.5b (~1 GB) - runs on most machines."),
  );
  list.appendChild(
    makeWarningItem("Going bigger? ", "", [
      makeWarningLink(),
      document.createTextNode(" first."),
    ]),
  );

  showAckModal({
    ackPref: CONFIG.OLLAMA_ACKNOWLEDGED_PREF,
    contentNodes: [title, lead, list],
    logTag: "ollama-warning",
  });
};

const maybeShowLocalWarning = () => {
  const title = h("h3", {
    class: "zao-warning-title",
    text: "Heads up: Built-in AI runs inside Zen",
  });
  const lead = h("p", { class: "zao-warning-lead" });
  lead.appendChild(document.createTextNode(
    "Built-in AI runs inside Zen, with nothing to install. Hundreds of tabs may slow the browser for a moment. Its groups are simpler than Ollama's. ",
  ));
  lead.appendChild(makeWarningLink());

  showAckModal({
    ackPref: CONFIG.LOCAL_ACKNOWLEDGED_PREF,
    contentNodes: [title, lead],
    logTag: "local-warning",
  });
};

/**
 * Show the one-shot resource warning modal for `engine` ("ollama" or "local")
 * if it has not been acknowledged yet. Other values are ignored.
 */
export const maybeShowEngineWarning = (engine) => {
  if (engine === "ollama") maybeShowOllamaWarning();
  else if (engine === "local") maybeShowLocalWarning();
};

const makeSegGroup = (label, options, onSelect, { compact = false } = {}) => {
  const group = h("div", { class: compact ? "zao-seg is-compact" : "zao-seg" });
  group.setAttribute("role", "group");
  group.setAttribute(ARIA_LABEL_ATTR, label);
  const buttons = new Map();
  for (const [value, text] of options) {
    const btn = h("button", { class: "zao-seg-btn", text });
    btn.type = "button";
    btn.dataset.value = value;
    btn.setAttribute(ARIA_PRESSED_ATTR, "false");
    btn.addEventListener("click", () => onSelect(value));
    group.appendChild(btn);
    buttons.set(value, btn);
  }
  return { group, buttons };
};

const setSegState = (buttons, activeValue, { disabled = false, hiddenValues = null } = {}) => {
  for (const [value, btn] of buttons) {
    const isHidden = Boolean(hiddenValues?.has(value));
    btn.hidden = isHidden;
    btn.disabled = disabled || isHidden;
    btn.setAttribute(ARIA_PRESSED_ATTR, value === activeValue ? "true" : "false");
  }
};

const makeFieldBlock = (headingText, controlNode, captionClass = "zao-ai-caption") => {
  const block = h("div", { class: "zao-glist zao-ai-block" });
  const item = h("div", { class: "zao-gi is-stack" });
  const head = h("div", { class: "zao-ai-engine-head" });
  const heading = h("div", { class: "zao-ai-heading", text: headingText });
  const caption = h("p", { class: captionClass });
  head.appendChild(heading);
  head.appendChild(controlNode);
  item.appendChild(head);
  item.appendChild(caption);
  block.appendChild(item);
  return { block, caption };
};

const makeInlineSubRow = (labelText, controlNode) => {
  const row = h("div", { class: "zao-inline-sub-row" });
  const info = h("div", { class: "zao-inline-sub-info" });
  const label = h("div", { class: "zao-inline-sub-label", text: labelText });
  const desc = h("p", { class: "zao-inline-sub-desc" });
  info.appendChild(label);
  info.appendChild(desc);
  row.appendChild(info);
  row.appendChild(controlNode);
  return { row, desc };
};

/**
 * Count the same eligible, non-skipped tabs as the wand using its browser
 * window. Settings can be hosted in an about:preferences content document.
 */
const countOrganizableTabs = (dialog) => {
  const ownWindow = dialog.ownerGlobal || globalThis.window;
  const browserWindow = ownWindow?.gZenWorkspaces
    ? ownWindow
    : ownWindow?.browsingContext?.top?.embedderElement?.ownerGlobal ||
      globalThis.Services?.wm?.getMostRecentWindow?.("navigator:browser");
  const workspaceId = browserWindow?.gZenWorkspaces?.activeWorkspace;
  if (!workspaceId) return 0;
  const patterns = readSkipDomainsPref();
  return getEligibleTabs(workspaceId, browserWindow.gBrowser).tabs
    .filter((tab) => !isSkippedDomainTab(tab, patterns)).length;
};

/**
 * Build the Proposal B AI Sorting panel, hide the 4 native mode/engine dropdown
 * rows in `.zao-hidden-native-prefs`, and reparent the 4 connection/performance
 * rows into `<details class="zao-ai-drawer">`. Returns the panel root with a
 * `_zaoRefresh({ reopened })` hook; registers a single pref observer cleaned up
 * by `teardownAIPanelObserver()`.
 */
export const buildAIPanel = (dialog, { findPrefRow } = {}) => {
  const panel = h("div", { class: "zao-ai-panel" });
  const lookupRow = (prefName) => (findPrefRow ? findPrefRow(dialog, prefName) : null);

  let customForced = false;
  let lastUnmatchedAction = DEFAULT_AI_NEW_GROUP_BEHAVIOR;
  let lastRebuildPreview = true;
  let thinkingCheck = null;

  const rememberModeFromPrefs = () => {
    const engine = getAIEngine();
    const rawNewGroup = readStringPref(
      CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF,
      DEFAULT_AI_NEW_GROUP_BEHAVIOR,
    );
    const ng = getEffectiveNewGroupBehavior(engine, rawNewGroup);
    if (ng === IDENTIFY_ONLY_BEHAVIOR) lastRebuildPreview = true;
    else if (ng === "fresh-categories") lastRebuildPreview = false;
    else if (UNMATCHED_MODES.has(ng)) lastUnmatchedAction = ng;
  };

  let syncPanel = () => {};

  // 1. AI engine segmented picker.
  const engineSeg = makeSegGroup(
    "AI engine",
    ENGINE_OPTIONS.map(([id, label]) => [id, label]),
    (value) => {
      // Always write canonical "off" (never "") to AI_ENGINE_PREF.
      const canonical = value === "local" || value === "ollama" ? value : "off";
      writePrefsBatch([[CONFIG.AI_ENGINE_PREF, canonical]], syncPanel);
    },
  );
  const engineBlock = makeFieldBlock("AI engine", engineSeg.group);
  panel.appendChild(engineBlock.block);

  // 2. Off-state notice.
  const offNotice = h("div", { class: "zao-ai-off-panel", text: OFF_STATE_TEXT });
  panel.appendChild(offNotice);

  // 3. Active controls container (shown for local / ollama).
  const activeWrap = h("div", { class: "zao-ai-active" });
  panel.appendChild(activeWrap);

  // 3a. 2x2 Intent radio cards.
  const intentHeading = h("p", { class: "zao-ghead zao-ai-heading", text: "How should AI help?" });
  const intentGrid = h("div", { class: "zao-intent-grid" });
  intentGrid.setAttribute("role", "radiogroup");
  intentGrid.setAttribute(ARIA_LABEL_ATTR, "How should AI help?");

  const intentCards = new Map();
  for (const card of INTENT_CARDS) {
    const btn = h("button", { class: "zao-intent-card" });
    btn.type = "button";
    btn.dataset.intent = card.id;
    btn.setAttribute("role", "radio");
    btn.setAttribute("aria-checked", "false");
    const radioDot = h("span", { class: "zao-radio-dot" });
    radioDot.setAttribute("aria-hidden", "true");
    const copyWrap = h("span", { class: "zao-intent-copy" });
    const titleEl = h("span", { class: "zao-intent-title", text: card.title });
    titleEl.appendChild(svgIcon(card.icon));
    const descEl = h("span", { class: "zao-intent-desc" });
    copyWrap.appendChild(titleEl);
    copyWrap.appendChild(descEl);
    btn.appendChild(radioDot);
    btn.appendChild(copyWrap);
    btn.addEventListener("click", () => {
      const engine = getAIEngine();
      if (btn.hidden) return;
      const patch = applyAIIntentPreset(card.id, { engine, lastRebuildPreview });
      customForced = Boolean(patch.customForced);
      const writes = [];
      if (engine === "ollama") {
        writes.push([CONFIG.AI_OLLAMA_CUSTOM_ACTIVE_PREF, customForced ? customActiveValue() : ""]);
      }
      if (patch.newGroupBehavior !== undefined) {
        writes.push([CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, patch.newGroupBehavior]);
        if (UNMATCHED_MODES.has(patch.newGroupBehavior)) {
          lastUnmatchedAction = patch.newGroupBehavior;
        }
      }
      if (customForced && getAINewGroupBehavior() === BRAINSTORM_BEHAVIOR) {
        writes.push([CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, lastUnmatchedAction]);
      }
      if (patch.existingBehavior !== undefined) {
        writes.push([CONFIG.AI_EXISTING_BEHAVIOR_PREF, patch.existingBehavior]);
      }
      if (writes.length > 0) writePrefsBatch(writes, syncPanel);
      else syncPanel();
    });
    intentGrid.appendChild(btn);
    intentCards.set(card.id, { btn, descEl, card });
  }
  intentGrid.addEventListener("keydown", (event) => {
    const visible = [...intentCards.values()].map(({ btn }) => btn).filter((btn) => !btn.hidden);
    const current = visible.indexOf(event.target);
    if (current < 0) return;
    const direction = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!direction) return;
    event.preventDefault();
    const next = visible[(current + direction + visible.length) % visible.length];
    next.focus();
    next.click();
  });
  activeWrap.appendChild(intentHeading);
  activeWrap.appendChild(intentGrid);

  // 3b. Conditional inline sub-panel (Auto-Tidy preview switch / Custom rows).
  const subPanel = h("div", { class: "zao-inline-sub" });
  activeWrap.appendChild(subPanel);

  const previewSwitchBtn = h("button", { class: "zao-sw-btn" });
  previewSwitchBtn.type = "button";
  previewSwitchBtn.setAttribute("role", "switch");
  previewSwitchBtn.setAttribute(ARIA_LABEL_ATTR, "Preview before rearranging tabs");
  previewSwitchBtn.setAttribute("aria-checked", "true");
  previewSwitchBtn.addEventListener("click", () => {
    const ng = getAINewGroupBehavior();
    const nextPreview = ng !== IDENTIFY_ONLY_BEHAVIOR;
    lastRebuildPreview = nextPreview;
    writePrefsBatch(
      [[CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, nextPreview ? IDENTIFY_ONLY_BEHAVIOR : "fresh-categories"]],
      syncPanel,
    );
  });
  const previewRow = makeInlineSubRow("Preview before rearranging tabs", previewSwitchBtn);
  subPanel.appendChild(previewRow.row);

  const scopeSeg = makeSegGroup(
    "What AI organizes",
    SCOPE_OPTIONS,
    (scope) => {
      const engine = getAIEngine();
      const nextMode =
        scope === "rebuild"
          ? lastRebuildPreview
            ? IDENTIFY_ONLY_BEHAVIOR
            : "fresh-categories"
          : getEffectiveNewGroupBehavior(engine, lastUnmatchedAction);
      writePrefsBatch([[CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, nextMode]], syncPanel);
    },
    { compact: true },
  );
  const scopeRow = makeInlineSubRow("What AI organizes", scopeSeg.group);
  subPanel.appendChild(scopeRow.row);

  const existingSeg = makeSegGroup(
    "Existing matches",
    EXISTING_OPTIONS,
    (val) => {
      writePrefsBatch([[CONFIG.AI_EXISTING_BEHAVIOR_PREF, val]], syncPanel);
    },
    { compact: true },
  );
  const existingRow = makeInlineSubRow("Existing matches", existingSeg.group);
  subPanel.appendChild(existingRow.row);

  const newGroupSeg = makeSegGroup(
    "New groups",
    NEW_GROUP_OPTIONS,
    (val) => {
      lastUnmatchedAction = val;
      writePrefsBatch([[CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, val]], syncPanel);
    },
    { compact: true },
  );
  const newGroupRow = makeInlineSubRow("New groups", newGroupSeg.group);
  subPanel.appendChild(newGroupRow.row);

  const thinkingSeg = makeSegGroup(
    "Thinking",
    [
      [CUSTOM_THINKING.OFF, "Off"],
      [CUSTOM_THINKING.ENABLED, "Per batch"],
      [CUSTOM_THINKING.FINAL_PASS, "Final pass"],
      [CUSTOM_THINKING.RECONCILE, "Both"],
    ],
    (mode) => {
      writePrefsBatch([
        [CONFIG.AI_OLLAMA_CUSTOM_THINKING_PREF, mode],
        [CONFIG.AI_OLLAMA_CUSTOM_ACTIVE_PREF, customActiveValue(mode)],
      ], syncPanel);
    },
    { compact: true },
  );
  const thinkingRow = makeInlineSubRow("Thinking", thinkingSeg.group);
  setText(thinkingRow.desc, "Lets the model reason longer before answering. Slower.");
  subPanel.appendChild(thinkingRow.row);

  const groupNamesSeg = makeSegGroup(
    "Group names",
    [
      [CUSTOM_GROUP_NAMES.PER_BATCH, "Per batch"],
      [CUSTOM_GROUP_NAMES.SHARED, "Shared"],
    ],
    (mode) => {
      writePrefsBatch([
        [CONFIG.AI_OLLAMA_CUSTOM_GROUP_NAMES_PREF, mode],
        [CONFIG.AI_OLLAMA_CUSTOM_ACTIVE_PREF, customActiveValue(undefined, mode)],
      ], syncPanel);
    },
    { compact: true },
  );
  const groupNamesRow = makeInlineSubRow("Group names", groupNamesSeg.group);
  setText(groupNamesRow.desc, "Shared reuses names across batches, giving fewer groups on large sets.");
  subPanel.appendChild(groupNamesRow.row);

  // 3c. Learn keyword rules from tabs (Ollama only).
  const titleLearningSeg = makeSegGroup(
    "Suggest title keywords",
    TITLE_LEARNING_OPTIONS,
    (val) => {
      writePrefsBatch([[CONFIG.AI_TITLE_LEARNING_PREF, val]], syncPanel);
    },
    { compact: true },
  );
  const titleLearningBlock = makeFieldBlock(
    "Suggest title keywords",
    titleLearningSeg.group,
  );
  activeWrap.appendChild(titleLearningBlock.block);

  // 4. Live wand summary strip (always visible across off/local/ollama).
  const wandSummary = h("div", { class: "zao-wand-summary" });
  wandSummary.setAttribute("role", "status");
  wandSummary.setAttribute("aria-live", "polite");
  const wandHeading = h("div", { class: "zao-wand-heading", text: "When you click the wand" });
  const wandText = h("p", { class: "zao-wand-text" });
  const wandNote = h("p", { class: "zao-wand-note" });
  wandNote.hidden = true;
  wandSummary.appendChild(wandHeading);
  wandSummary.appendChild(wandText);
  wandSummary.appendChild(wandNote);
  const timingNote = h("p", {
    class: "zao-wand-note zao-wand-timing",
    text: "With more than 100 eligible tabs, Ollama can take several minutes depending on your hardware and model.",
  });
  const thinkingNote = h("p", { class: "zao-wand-note zao-wand-thinking" });
  wandSummary.appendChild(timingNote);
  wandSummary.appendChild(thinkingNote);
  panel.appendChild(wandSummary);

  // 5. Collapsible <details> drawer reparenting the native connection/perf rows.
  const { drawer, title: drawerTitle, meta: drawerMeta, body: drawerBody } = makeDrawer();

  const ollamaRows = DRAWER_OLLAMA_PREFS.map((prefName) => lookupRow(prefName)).filter(Boolean);
  const localRows = DRAWER_LOCAL_PREFS.map((prefName) => lookupRow(prefName)).filter(Boolean);
  for (const row of [...ollamaRows, ...localRows]) {
    splitRowLabel(row);
    drawerBody.appendChild(row);
  }
  const drawerTip = makeDrawerTip();
  drawerBody.appendChild(drawerTip);
  panel.appendChild(drawer);

  // 6. Hide ONLY the 4 native mode/engine dropdown rows (never cloned).
  const hiddenNativeWrap = h("div", { class: "zao-hidden-native-prefs" });
  for (const prefName of HIDDEN_AI_PREFS) {
    const row = lookupRow(prefName);
    if (row) hiddenNativeWrap.appendChild(row);
  }
  panel.appendChild(hiddenNativeWrap);

  const syncDrawerRows = (engine) => {
    const isOllama = engine === "ollama";
    const isLocal = engine === "local";
    drawer.hidden = !isOllama && !isLocal;
    drawerTip.classList.toggle(PREF_HIDDEN_CLASS, !isOllama);
    for (const row of ollamaRows) {
      row.classList.toggle(PREF_HIDDEN_CLASS, !isOllama);
    }
    for (const row of localRows) {
      row.classList.toggle(PREF_HIDDEN_CLASS, !isLocal);
    }
    if (isOllama) {
      setText(drawerTitle, "Connection & model");
      const warmth = isOllamaWarmupEnabled() ? "Keep warm" : "Load on demand";
      setText(drawerMeta, `${getOllamaModel()} \u00b7 ${warmth}`);
    } else if (isLocal) {
      setText(drawerTitle, "Performance");
      setText(drawerMeta, `Batch ${getLocalAIBatchSize()} (>75 tabs)`);
    }
  };

  // Hold one capability request per displayed host and model. Reopening settings
  // refreshes the status and the wand always verifies the actual run separately.
  const syncThinkingNote = (enabled) => {
    if (!enabled) {
      thinkingNote.hidden = true;
      thinkingCheck?.controller.abort();
      thinkingCheck = null;
      return;
    }
    const host = normalizeOllamaHost(getOllamaHost());
    const model = getOllamaModel();
    if (thinkingCheck?.host === host && thinkingCheck.model === model) {
      // An unverified model leaves the note empty; the wand run still reports it.
      thinkingNote.hidden = !thinkingNote.textContent;
      return;
    }
    thinkingCheck?.controller.abort();
    const controller = new AbortController();
    thinkingCheck = { host, model, controller };
    setText(thinkingNote, "Checking whether this model supports Thinking...");
    thinkingNote.hidden = false;
    void checkOllamaThinking(host, model, controller.signal).then((status) => {
      if (thinkingCheck?.controller !== controller) return;
      let message = "";
      if (status.think) message = "This model supports Thinking.";
      else if (status.unsupported) message = describeThinkingRequirement(status);
      setText(thinkingNote, message);
      thinkingNote.hidden = !message;
    });
  };

  syncPanel = () => {
    const engine = getAIEngine();
    const isOff = engine === "off";
    const isOllama = engine === "ollama";
    const rawNewGroup = readStringPref(
      CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF,
      DEFAULT_AI_NEW_GROUP_BEHAVIOR,
    );
    const effectiveNewGroup = getEffectiveNewGroupBehavior(engine, rawNewGroup);
    const existingBehavior = getAIExistingBehavior();
    const titleLearning = getAITitleLearning();
    const thinkingMode = isOllama ? getOllamaCustomThinking() : CUSTOM_THINKING.OFF;
    const preset = detectAIIntentPreset({
      engine,
      newGroupBehavior: effectiveNewGroup,
      existingBehavior,
      customForced: customForced || (isOllama && effectiveNewGroup !== BRAINSTORM_BEHAVIOR &&
        isOllamaCustomActive()),
    });
    const isRebuild = REBUILD_MODES.has(effectiveNewGroup);
    const isPrompt = effectiveNewGroup === "prompt";

    setSegState(engineSeg.buttons, engine);
    setText(engineBlock.caption, ENGINE_SUBTITLES.get(engine) || "");

    offNotice.hidden = !isOff;
    activeWrap.hidden = isOff;
    intentGrid.classList.toggle("is-ollama", isOllama);

    for (const { btn, descEl, card } of intentCards.values()) {
      btn.hidden = card.id === AI_INTENT_PRESETS.BRAINSTORM && !isOllama;
      const selected = card.id === preset;
      btn.setAttribute("aria-checked", selected ? "true" : "false");
      btn.classList.toggle("is-selected", selected);
      setText(descEl, card.desc(engine));
    }

    const showPreviewSwitch =
      preset === AI_INTENT_PRESETS.FRESH_REBUILD ||
      (preset === AI_INTENT_PRESETS.CUSTOM && isRebuild);
    const showCustom = preset === AI_INTENT_PRESETS.CUSTOM;
    subPanel.hidden = !showPreviewSwitch && !showCustom;
    subPanel.classList.toggle("is-auto-tidy-card", showPreviewSwitch && !showCustom);

    previewRow.row.hidden = !showPreviewSwitch;
    const previewOn = effectiveNewGroup === IDENTIFY_ONLY_BEHAVIOR;
    previewSwitchBtn.setAttribute("aria-checked", previewOn ? "true" : "false");
    setText(
      previewRow.desc,
      previewOn
        ? "Shows a preview so you can change groups before tabs move."
        : "Rearranges tabs immediately and dissolves empty groups; saved rules stay untouched.",
    );

    scopeRow.row.hidden = !showCustom;
    setSegState(scopeSeg.buttons, isRebuild ? "rebuild" : "unmatched");
    setText(
      scopeRow.desc,
      isRebuild
        ? "Like Arc's Tidy: ignores rules and re-sorts every tab."
        : "Runs your saved Group Rules first, then sends leftovers to AI.",
    );

    const showExisting = showCustom && isOllama && !isRebuild;
    existingRow.row.hidden = !showExisting;
    existingRow.row.classList.toggle("is-disabled", isPrompt);
    setSegState(existingSeg.buttons, existingBehavior, { disabled: isPrompt });
    setText(
      existingRow.desc,
      isPrompt
        ? "Paused in Zen edit dialog mode so sites are never saved without your review."
        : "Choose whether tabs moved into existing groups save their site.",
    );

    const showNewGroup = showCustom && !isRebuild;
    newGroupRow.row.hidden = !showNewGroup;
    setSegState(newGroupSeg.buttons, effectiveNewGroup, {
      hiddenValues: isOllama ? null : new Set(["prompt"]),
    });
    setText(
      newGroupRow.desc,
      isOllama
        ? "Choose how brand-new AI groups are handled."
        : "Built-in AI applies the same save rule to existing matches and new groups.",
    );

    thinkingRow.row.hidden = !showCustom || !isOllama;
    setSegState(thinkingSeg.buttons, thinkingMode);
    groupNamesRow.row.hidden = thinkingRow.row.hidden;
    setSegState(groupNamesSeg.buttons, getOllamaCustomGroupNames());

    titleLearningBlock.block.hidden = !isOllama;
    const pauseReason = getTitleLearningPauseReason({
      engine,
      newGroupBehavior: effectiveNewGroup,
      existingBehavior,
    });
    const isPaused = Boolean(pauseReason);
    // A mode note only matters when the saved choice would otherwise run; Off keeps its normal caption.
    const showPauseNote = isPaused && titleLearning !== AI_TITLE_LEARNING_MODES.OFF;
    titleLearningBlock.block.classList.toggle("is-disabled", isPaused);
    setSegState(titleLearningSeg.buttons, titleLearning, { disabled: isPaused });
    titleLearningBlock.caption.classList.toggle("is-note", showPauseNote);
    setText(
      titleLearningBlock.caption,
      showPauseNote
        ? pauseReason
        : TITLE_LEARNING_CAPTIONS[titleLearning] || TITLE_LEARNING_CAPTIONS.off,
    );

    const summary = getWandSummary({
      engine,
      newGroupBehavior: effectiveNewGroup,
      existingBehavior,
      titleLearning,
    });
    setText(wandText, summary.sentence);
    wandNote.hidden = !summary.note;
    setText(wandNote, summary.note || "");

    timingNote.hidden = !isOllama || countOrganizableTabs(dialog) <= 100;
    syncThinkingNote(isOllama && (effectiveNewGroup === BRAINSTORM_BEHAVIOR ||
      (showCustom && thinkingMode !== CUSTOM_THINKING.OFF)));
    syncDrawerRows(engine);
  };

  panel._zaoRefresh = ({ reopened = false } = {}) => {
    if (reopened) {
      syncThinkingNote(false);
      customForced = false;
      rememberModeFromPrefs();
    }
    syncPanel();
  };

  rememberModeFromPrefs();
  syncPanel();
  const listener = { panel, sync: syncPanel };
  panel._zaoObservePrefs = () => {
    ensureAIPrefObserver();
    activeSyncListeners.add(listener);
  };
  panel._zaoDispose = () => {
    syncThinkingNote(false);
    if (activeSyncListeners.delete(listener) && activeSyncListeners.size === 0) {
      teardownAIPanelObserver();
    }
  };
  panel._zaoObservePrefs();
  return panel;
};
