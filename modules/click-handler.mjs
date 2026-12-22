// Zen Tab Wand — tidy-button click orchestrator.
// Sequences: wiggle → consolidate → load rules → dissolve stale → enumerate tabs
//            → Pass 1 → apply → optional Pass 2 → ungrouped-to-top → rule-order sort → sync colors.

import { CONFIG, FOLDER_GROUP_SELECTOR, LOG, BUILD_VERSION, closestFolderGroup } from "./config.mjs";
// (CONFIG is used inside the click pipeline for thresholds, pref names, and DOM ids.)
import { loadRules, readRulesPref, readSkipDomainsPref, isMinimalStyle, isStrictRulesEnforced, isBreakUpUnruledEnabled, isKeepCollapsedEnabled, isRuleOrderSortEnabled, getProgressFillByTabs, getAIEngine, getOllamaHost, getOllamaModel, getAINewGroupBehavior, getAIExistingBehavior, getAITitleLearning, getOllamaCustomThinking, isOllamaCustomActive, getOllamaBatchSize } from "./rules.mjs";
import { getEligibleTabs, isSkippedDomainTab, isTabStillEligible } from "./tabs.mjs";
import {
  applyRuleOrdering,
  collectLiveWorkspaceGroups,
  consolidateDuplicateGroups,
  dissolveStaleGroups,
  dissolveEmptyGroups,
  getWorkspaceElement,
  getWorkspaceTabsContainer,
  moveTabsToTop,
  moveUngroupedToTop,
  settleTabList,
  syncAllGroupColors,
} from "./groups.mjs";
import { captureWorkspaceSnapshot, commitUndoSnapshotIfChanged } from "./undo.mjs";

export { settleTabList };
import { runPass1, applyPass1 } from "./pass1.mjs";
import { runPass2, runPass2Fresh, applyPass2, emptyPlan } from "./ai.mjs";
import { createProgressTracker } from "./progress-tracker.mjs";
import { checkOllamaReady, reportOllamaError, normalizeOllamaHost, runPass2Ollama, runPass2OllamaFresh, runOllamaBrainstorm, classifyExistingGroupsBatch, proposeTitleTermPatches, describeOllamaFailure } from "./ollama.mjs";
import {
  getWorkspaceWandButton,
  scrollWorkspaceToTop,
  setWandProgressState,
} from "./browser-ui.mjs";
import {
  BRAINSTORM_BEHAVIOR,
  CUSTOM_THINKING,
  DEFAULT_AI_EXISTING_BEHAVIOR,
  DEFAULT_AI_NEW_GROUP_BEHAVIOR,
  BRAINSTORM_REVIEW_POLICY,
  IDENTIFY_ONLY_BEHAVIOR,
} from "./ai-engine-fields.mjs";
import { checkOllamaThinking, describeThinkingRequirement } from "./ollama-transport.mjs";
import { MERGE_FAILED_NOTE, showPreviewModal } from "./preview-modal.mjs";
import { showToast } from "./ui-toast.mjs";

const DOUBLE_CLICK_GRACE_MS = 400;

// Single-flight state for this browser window: at most one organize run may be
// active at a time across all workspaces. Guarded `finally` compares object
// identity (`activeRun === currentRun`) so a slow aborted run never clears a newer run.
let activeRun = null;

/**
 * Return the currently active single-flight run descriptor, or null when idle.
 */
export const getActiveRun = () => activeRun;

/**
 * Abort and clear any active run state for deterministic test isolation.
 */
export const resetActiveRunForTests = () => {
  const prev = activeRun;
  activeRun = null;
  if (!prev) return;
  prev.controller?.abort?.();
  if (prev.workspaceId) {
    setWandProgressState(getWorkspaceElement(prev.workspaceId), null);
  }
};

// Module-version stamp so we can confirm the latest copy is loaded in the running window.
// If you don't see this in the Browser Console after restart, ES module cache is stale.
console.log(`${LOG} click-handler.mjs loaded — v${BUILD_VERSION}`);

const getTidyButton = (workspaceId) =>
  getWorkspaceWandButton(getWorkspaceElement(workspaceId));

const filterPlanForLiveTabs = (plan, workspaceId) => ({
  ...plan,
  assignedToExisting: (plan.assignedToExisting || []).filter((a) =>
    isTabStillEligible(a?.tabInfo?._tab, workspaceId, a?.tabInfo?.url)
  ),
  newGroups: (plan.newGroups || [])
    .map((g) => ({
      ...g,
      tabs: (g.tabs || []).filter((t) => isTabStillEligible(t?._tab, workspaceId, t?.url)),
    }))
    .filter((g) => g.tabs.length > 0),
  skipped: (plan.skipped || []).filter((t) =>
    isTabStillEligible(t?._tab, workspaceId, t?.url)
  ),
});

const buildTitleAuditGroups = (tabs, rules) => {
  const ruleNameByLower = new Map(rules.map((r) => [String(r.name || "").toLocaleLowerCase(), r.name]));
  const byName = new Map();
  for (const tab of tabs || []) {
    const currentName = closestFolderGroup(tab._tab)?.getAttribute("label") || tab.currentGroup || "";
    const ruleName = ruleNameByLower.get(String(currentName).toLocaleLowerCase());
    if (!ruleName) continue;
    if (!byName.has(ruleName)) byName.set(ruleName, { name: ruleName, tabs: [] });
    byName.get(ruleName).tabs.push(tab);
  }
  return [...byName.values()].filter((g) => g.tabs.length > 0);
};

const wiggleButton = (workspaceId) => {
  try {
    const button = getTidyButton(workspaceId);
    if (!button) return;
    button.classList.remove("zao-wiggling");
    // Reading offsetWidth forces a synchronous layout flush. This is the standard
    // "restart a CSS animation" trick: without it, removing and immediately
    // re-adding the class is collapsed into one no-op by the browser, so rapid
    // re-clicks wouldn't see the animation play again.
    void button.offsetWidth;
    button.classList.add("zao-wiggling");
    setTimeout(() => {
      if (button.isConnected) button.classList.remove("zao-wiggling");
    }, CONFIG.WIGGLE_DURATION_MS);
  } catch (e) {
    console.error(`${LOG} wiggle error:`, e);
  }
};

// Predict whether the current run configuration will pause at the Preview Modal
// so tooltips use "Classifying" / "Classified" instead of "Sorting" / "Sorted".
const willRunUsePreviewModal = ({
  aiEngine,
  isFreshMode,
  isIdentifyOnly,
  newGroupBehavior,
  titleAuditGroups,
}) => {
  if (isIdentifyOnly) return true;
  if (aiEngine !== "ollama" || isFreshMode || newGroupBehavior === "prompt") return false;
  if (titleAuditGroups.length > 0) return true;
  return (
    getAIExistingBehavior() === DEFAULT_AI_EXISTING_BEHAVIOR ||
    newGroupBehavior === DEFAULT_AI_NEW_GROUP_BEHAVIOR
  );
};

// Map pending tabs into target rule buckets using Ollama batch classification.
// Batches run sequentially inside classifyExistingGroupsBatch; a failed batch
// toasts and rethrows so the preview modal keeps its plan and pending tabs.
const classifyIntoRuleBuckets = async (pendingTabs, targetRules, runContext) => {
  let assignmentMap;
  try {
    assignmentMap = await classifyExistingGroupsBatch(
      pendingTabs,
      targetRules,
      runContext.thinking?.host ?? getOllamaHost(),
      runContext.thinking?.model ?? getOllamaModel(),
      runContext,
    );
  } catch (e) {
    if (!runContext?.signal?.aborted) showToast(describeOllamaFailure(e));
    throw e;
  }
  const assignments = [];
  const skipped = [];
  for (let i = 0; i < pendingTabs.length; i++) {
    const groupName = assignmentMap.get(i);
    if (groupName) assignments.push({ tabInfo: pendingTabs[i], groupName });
    else skipped.push(pendingTabs[i]);
  }
  return { assignments, skipped };
};

// Convert (currentGroup, targetGroup) into a single-word description of what
// Pass 1 will do for this tab. Used for the diagnostic table only.
const actionFor = (currentGroup, targetGroup) => {
  if (!targetGroup) return "leave";        // no rule matched
  if (targetGroup === currentGroup) return "stay";
  if (currentGroup) return "move";          // tab is in a different group
  return "group";                           // tab is currently ungrouped
};

// Stickiness for rule-considering modes: don't let the AI pull a tab OUT of
// a user-organized group INTO a brand-new AI-invented category. Reclassifying
// into an EXISTING group (assignedToExisting) is still allowed — that's the
// wand correcting wrong placement. Fresh / identify-only opt out of this by
// design (those modes are full re-orgs), so callers only apply this to plain
// runPass2 / runPass2Ollama results, never runPass2Fresh / runPass2OllamaFresh.
// Applies regardless of which engine produced newGroups — TIDY_FUSION means
// the local engine can invent new groups too now, so this can no longer be
// Ollama-only.
const applyStickiness = (pass2) => {
  if (!pass2.newGroups?.length) return;
  const displaced = [];
  for (const g of pass2.newGroups) {
    const stays = [];
    for (const t of g.tabs) {
      if (t.currentGroup) displaced.push(t);
      else stays.push(t);
    }
    g.tabs = stays;
  }
  pass2.newGroups = pass2.newGroups.filter((g) => g.tabs.length > 0);
  if (displaced.length > 0) {
    console.log(
      `${LOG} stickiness: kept ${displaced.length} already-grouped tab(s) in place rather than moving to new AI group(s):`,
      displaced.map((t) => `${t.hostname} (in "${t.currentGroup}")`)
    );
    pass2.skipped = [...(pass2.skipped || []), ...displaced];
  }
};

/**
 * Resolve Ollama Custom's Thinking setting for an AI step over `inputCount` tabs.
 * `blocker` is the toast text when the model cannot be confirmed. Final pass
 * needs no check for a single batch, since no final pass happens then.
 */
const resolveCustomThinking = async (inputCount, signal) => {
  const mode = isOllamaCustomActive() ? getOllamaCustomThinking() : CUSTOM_THINKING.OFF;
  if (mode === CUSTOM_THINKING.OFF) return {};
  if (mode === CUSTOM_THINKING.FINAL_PASS && inputCount <= getOllamaBatchSize()) return {};
  const host = getOllamaHost();
  const model = getOllamaModel();
  const status = await checkOllamaThinking(host, model, signal);
  if (signal.aborted) return {};
  if (!status.think) return { blocker: describeThinkingRequirement(status) };
  return {
    thinking: {
      host,
      model,
      think: mode !== CUSTOM_THINKING.FINAL_PASS && status.think,
      finalThink: mode !== CUSTOM_THINKING.ENABLED && status.think,
    },
  };
};

const defaultNow = () => globalThis.performance?.now?.() ?? Date.now();

/**
 * Push ungrouped tabs to the top of `workspaceId`, optionally apply rule-order
 * sorting (with a preceding tab-index settle), and optionally sync rule styling
 * while updating whether any DOM or style mutation occurred.
 */
const orderAndSyncWorkspace = (
  workspaceId,
  rules,
  { isFreshLike, didMutateDom, settleStage, syncColors = true },
) => {
  let mutated = didMutateDom;

  const movedUp = moveUngroupedToTop(workspaceId);
  if (movedUp > 0) {
    mutated = true;
    console.log(`${LOG} moved ${movedUp} ungrouped tab(s) to the top of the list`);
  }

  if (!isFreshLike && isRuleOrderSortEnabled()) {
    settleTabList(settleStage);
    const ordered = applyRuleOrdering(workspaceId, rules);
    if (ordered.groupsMoved > 0 || ordered.tabsMoved > 0) {
      mutated = true;
      console.log(
        `${LOG} rule-order sort: moved ${ordered.groupsMoved} group(s), reordered ${ordered.tabsMoved} tab(s) across ${ordered.groupsSorted} group(s)`
      );
    }
  }

  if (syncColors) {
    const preColorSnap = !mutated ? captureWorkspaceSnapshot(workspaceId) : null;
    const colored = syncAllGroupColors(workspaceId, rules);
    if (colored > 0) {
      console.log(`${LOG} synced styling on ${colored} group(s) (minimal=${isMinimalStyle()})`);
    }
    if (preColorSnap && colored > 0) {
      const postColorSnap = captureWorkspaceSnapshot(workspaceId);
      if (postColorSnap && postColorSnap.signature !== preColorSnap.signature) {
        mutated = true;
      }
    }
  }

  return mutated;
};

/**
 * Handle a wand button click with single-flight protection per window.
 * Ignores rapid double-clicks within DOUBLE_CLICK_GRACE_MS (400ms); later clicks
 * while a run is live abort it (or toast if still cancelling) and clear its
 * originating workspace UI without starting a second run. Accepts `{ now }` for tests.
 */
export const handleOrganizeClick = async (options = {}) => {
  const nowFn = typeof options?.now === "function" ? options.now : defaultNow;
  const clickTime = nowFn();

  const workspaceId = window.gZenWorkspaces?.activeWorkspace;

  if (activeRun) {
    if (activeRun.completing) {
      return;
    }
    if (activeRun.cancelling) {
      console.debug(`${LOG} run in workspace ${activeRun.workspaceId} is still cancelling`);
      showToast("Still cancelling...");
      return;
    }
    if (clickTime - activeRun.startedAt < DOUBLE_CLICK_GRACE_MS) {
      console.debug(`${LOG} ignoring rapid double-click within ${DOUBLE_CLICK_GRACE_MS}ms grace window`);
      return;
    }
    const toCancel = activeRun;
    toCancel.cancelling = true;
    console.log(`${LOG} cancelling active run in workspace ${toCancel.workspaceId}`);
    toCancel.controller.abort();
    setWandProgressState(getWorkspaceElement(toCancel.workspaceId), null);
    if (workspaceId && toCancel.workspaceId && toCancel.workspaceId !== workspaceId) {
      showToast("Stopped sorting in another workspace");
    }
    return;
  }

  wiggleButton(workspaceId);

  if (!workspaceId) {
    console.warn(`${LOG} no active workspace`);
    return;
  }

  const controller = new AbortController();
  const { signal } = controller;
  const currentRun = {
    workspaceId,
    controller,
    startedAt: clickTime,
    cancelling: false,
    completing: false,
  };
  activeRun = currentRun;

  let didMutateDom = false;
  let didCompleteWork = false;
  let shouldRunPass2 = false;
  let pass2Succeeded = false;
  let appliedViaModal = false;
  let activeTracker = null;
  let settled = false;
  let undoCommitted = false;
  const fillByTabs = getProgressFillByTabs();
  const isBrainstorm = getAIEngine() === "ollama" && getAINewGroupBehavior() === BRAINSTORM_BEHAVIOR;
  let brainstormRulesObserver;
  let thinking;
  let preSnapshot = isBrainstorm ? null : captureWorkspaceSnapshot(workspaceId);

  const emitWandProgress = (state) => {
    if (signal.aborted || activeRun !== currentRun) return;
    setWandProgressState(getWorkspaceElement(workspaceId), state);
  };

  // Scope each Preview Modal Re-assign action to its own fresh progress tracker
  // over `pendingTabs` and clear the wand indicator again once the call settles.
  const withReassignProgress = async (pendingTabs, fn) => {
    const reassignFillByTabs = getProgressFillByTabs();
    const reassignTracker = createProgressTracker({
      totalTabs: pendingTabs.length,
      pass1Sorted: 0,
      isPreview: true,
      determinate: reassignFillByTabs,
      emit: emitWandProgress,
    });
    reassignTracker.start();
    const reassignContext = {
      thinking,
      workspaceId,
      signal,
      onProgress: (event) => {
        if (signal.aborted || activeRun !== currentRun) return;
        reassignTracker.update(event);
      },
    };
    try {
      return await fn(reassignContext);
    } finally {
      if (activeRun === currentRun) {
        setWandProgressState(getWorkspaceElement(workspaceId), null);
      }
    }
  };

  try {
    console.log(`${LOG} click START - v${BUILD_VERSION}`);

    if (isBrainstorm) {
      const patterns = readSkipDomainsPref();
      const tabs = getEligibleTabs(workspaceId).tabs.filter((tab) => !isSkippedDomainTab(tab, patterns));
      if (tabs.length === 0) return;
      let rulesChanged = false;
      brainstormRulesObserver = { observe() { rulesChanged = true; } };
      Services.prefs.addObserver(CONFIG.RULES_PREF, brainstormRulesObserver);
      const rulesSnapshot = Services.prefs.getStringPref(CONFIG.RULES_PREF, "");
      const rules = await loadRules();
      if (signal.aborted) return;

      const tracker = createProgressTracker({
        totalTabs: tabs.length, pass1Sorted: 0, isPreview: true, determinate: fillByTabs, emit: emitWandProgress,
      });
      tracker.start();
      const plan = await runOllamaBrainstorm(tabs, rules, {
        signal, onProgress: (event) => tracker.update(event),
      });
      if (signal.aborted || plan.aborted || plan.failed) return;
      setWandProgressState(getWorkspaceElement(workspaceId), null);

      const approved = await showPreviewModal({
        liveGroupNames: collectLiveWorkspaceGroups(workspaceId).map((g) => g.name),
        plan, rules, rulesSnapshot, rulesChangedWhilePlanning: rulesChanged, policy: BRAINSTORM_REVIEW_POLICY, signal,
      });
      if (!approved || signal.aborted) return;
      const livePlan = filterPlanForLiveTabs(approved, workspaceId);
      preSnapshot = captureWorkspaceSnapshot(workspaceId);
      const result = applyPass2(livePlan, workspaceId, rules, {
        policy: BRAINSTORM_REVIEW_POLICY, canSaveApprovedRules: () => !rulesChanged,
      });
      didMutateDom = result.movedToExisting > 0 || result.newGroupsCreated > 0;
      if (didMutateDom) {
        dissolveEmptyGroups(workspaceId);
        settleTabList();
        settled = true;
        scrollWorkspaceToTop(workspaceId);
      }
      if (fillByTabs && !signal.aborted) {
        currentRun.completing = true;
        tracker.complete({ applied: true });
        await tracker.dwellCompletion(signal);
      }
      return;
    }

    // 2. Load rules BEFORE the stale-group sweep so we know which group names are valid.
    let rules = await loadRules();
    if (signal.aborted) return;

    // Read AI engine + new-group behavior up front so Step 3 knows which
    // break-up setting applies.
    const aiEngine = getAIEngine();
    const newGroupBehavior = aiEngine !== "off" ? getAINewGroupBehavior() : "";
    const isFreshMode = newGroupBehavior === "fresh-categories";
    const isIdentifyOnly = newGroupBehavior === IDENTIFY_ONLY_BEHAVIOR;
    // Both fresh and identify-only reclassify ALL tabs and bypass Pass 1's apply.
    // Identify-only also gates the apply step on user confirmation via modal.
    const isFreshLike = isFreshMode || isIdentifyOnly;

    // Fresh-like modes merge duplicate groups only when they apply, so a
    // cancelled preview or failed run leaves the workspace untouched.
    const mergeDuplicateGroups = () => {
      const consolidation = consolidateDuplicateGroups(workspaceId, {
        keepCollapsed: isKeepCollapsedEnabled() && isBreakUpUnruledEnabled(aiEngine !== "off"),
      });
      if (consolidation.mergedLabels > 0 || consolidation.tabsMoved > 0) didMutateDom = true;
      if (consolidation.mergedLabels > 0) {
        console.log(`${LOG} consolidation: merged ${consolidation.mergedLabels} duplicate label(s), moved ${consolidation.tabsMoved} tab(s)`);
      }
    };
    if (!isFreshLike) mergeDuplicateGroups();

    // 3. Break up groups with no saved rule, only when the user turned it on for
    // this kind of sort. Fresh/preview modes keep live groups intact for safe
    // cancellation or failure rollback.
    if (!isFreshLike && isBreakUpUnruledEnabled(aiEngine !== "off")) {
      const dissolution = dissolveStaleGroups(workspaceId, rules, { keepCollapsed: isKeepCollapsedEnabled() });
      if (dissolution.dissolved > 0 || dissolution.ungrouped > 0) {
        didMutateDom = true;
      }
      if (dissolution.dissolved > 0) {
        console.log(`${LOG} dissolved ${dissolution.dissolved} stale group(s), ungrouped ${dissolution.ungrouped} tab(s)`);
      }
    }

    // 4. Enumerate eligible tabs (post-dissolution state) using the workspace
    // captured at click start so a mid-load workspace switch cannot swap targets.
    const allTabs = getEligibleTabs(workspaceId).tabs;
    if (allTabs.length === 0) {
      console.log(`${LOG} no eligible tabs in workspace ${workspaceId}`);
      return;
    }

    // 4b. Skip-domains tabs are excluded from Pass 1 and Pass 2 and parked at
    // the top of the workspace (fresh-like modes: only when they apply). The skip
    // list is authoritative, so manually grouping one is reverted on the next tidy.
    const skipPatterns = readSkipDomainsPref();
    const parked = allTabs.filter((t) => isSkippedDomainTab(t, skipPatterns));
    const parkedSet = new Set(parked);
    const tabs = allTabs.filter((t) => !parkedSet.has(t));

    const parkSkippedTabs = () => {
      const live = parked.filter((t) => isTabStillEligible(t._tab, workspaceId, t.url));
      if (live.length === 0) return;
      const moved = moveTabsToTop(live.map((t) => t._tab), workspaceId);
      if (moved > 0) didMutateDom = true;
      console.log(`${LOG} skip-domains: parked ${moved} tab(s) at the top of the workspace`);
    };
    if (!isFreshLike) parkSkippedTabs();
    let freshApplied = false;
    const applyDeferredTidy = () => {
      freshApplied = true;
      mergeDuplicateGroups();
      parkSkippedTabs();
    };

    if (tabs.length === 0) {
      // Auto-Tidy without a preview has nothing to wait for.
      if (isFreshMode) applyDeferredTidy();
      console.log(`${LOG} no non-skipped eligible tabs in workspace ${workspaceId}`);
      return;
    }

    // 5. Pass 1 matching + diagnostic logging.
    const { assignments, byGroup, unmatched, alreadyCorrect } = runPass1(tabs, rules);

    // Wrapped in try/finally so console.groupEnd always runs even if a later step
    // throws — otherwise the next click's logs would nest inside this group.
    console.groupCollapsed(
      `${LOG} Pass 1 — ${tabs.length} tabs · ${alreadyCorrect.length} already correct · ${byGroup.size} group(s) to update · ${unmatched.length} unmatched`
    );
    try {
      console.log("Per-tab assignments:");
      console.table(
        assignments.map(({ id, hostname, title, currentGroup, group }) => ({
          id,
          hostname,
          from: currentGroup || "—",
          to: group || "—",
          action: actionFor(currentGroup, group),
          title,
        }))
      );

      if (byGroup.size > 0) {
        console.log("Pending moves by group:");
        console.table(
          Array.from(byGroup.entries()).map(([name, items]) => ({
            target: name,
            count: items.length,
            from: items.map((t) => t.currentGroup || "—").join(", "),
            hosts: items.map((t) => t.hostname).join(", "),
          }))
        );
      }

      if (unmatched.length > 0) {
        console.log(`${unmatched.length} unmatched tab(s) — left in place:`);
        console.table(
          unmatched.map(({ id, hostname, title, currentGroup }) => ({
            id,
            hostname,
            currentGroup: currentGroup || "—",
            title,
          }))
        );
      }

      // 6. Apply Pass 1 moves — UNLESS we're in a fresh-like mode, where AI
      // is about to re-tidy everything (and identify-only may even cancel).
      if (!isFreshLike) {
        const result = applyPass1(byGroup, workspaceId, rules);
        if (result.createdGroups > 0 || result.movedToNew > 0 || result.movedToExisting > 0) {
          didMutateDom = true;
        }
        console.log(`${LOG} Applied: created ${result.createdGroups} new group(s), moved ${result.movedToNew} tab(s) into new groups, ${result.movedToExisting} tab(s) into existing groups.`);
        if (result.errors.length > 0) {
          console.warn(`${LOG} ${result.errors.length} error(s) during apply:`, result.errors);
        }

        // 6b. Strict rule enforcement (opt-in via Look & Feel toggle). After
        // Pass 1's moves, eject any unmatched tab that's still parked inside a
        // group — e.g. a `photos.google.com` tab that's inside "Google Utils"
        // but isn't in that rule's `domains[]`. Ejected tabs go to the top of
        // the workspace; if AI Pass 2 runs next, it gets a crack at re-placing
        // them. Strict mode never fires in fresh/identify-only modes — those
        // bypass Pass 1 entirely.
        if (isStrictRulesEnforced()) {
          const ruled = new Set(rules.map((r) => r.name));
          const candidates = unmatched.filter(
            (t) => ruled.has(t.currentGroup) && isTabStillEligible(t._tab, workspaceId, t.url),
          );
          if (candidates.length > 0) {
            const ejected = moveTabsToTop(candidates.map((t) => t._tab), workspaceId);
            if (ejected > 0) {
              didMutateDom = true;
              console.log(`${LOG} Strict: ejected ${ejected} unmatched tab(s) from rule groups`);
              // Update planning shape so downstream Pass 2 / diagnostics see
              // the new ungrouped reality.
              for (const t of candidates) t.currentGroup = null;
            }
          }
        }
      } else {
        console.log(`${LOG} Pass 1 apply skipped — ${newGroupBehavior} mode will ${isIdentifyOnly ? "preview" : "reclassify"} all ${tabs.length} tab(s)`);
      }

      const existingBehaviorForTitle = aiEngine === "ollama" ? getAIExistingBehavior() : "";
      const titleLearningMode = getAITitleLearning();
      const titleLearningWanted =
        aiEngine === "ollama" &&
        titleLearningMode !== "off" &&
        !isIdentifyOnly &&
        !isFreshMode &&
        newGroupBehavior !== "prompt" &&
        (existingBehaviorForTitle === DEFAULT_AI_EXISTING_BEHAVIOR || newGroupBehavior === DEFAULT_AI_NEW_GROUP_BEHAVIOR);
      const titleAuditGroups = titleLearningWanted ? buildTitleAuditGroups(tabs, rules) : [];

      // 7. Pass 2 (AI). Fresh-like modes run even when unmatched is empty - they
      // see ALL tabs and may re-cluster rule-matched ones. Other modes only fire
      // when there's something Pass 1 couldn't place. Ollama title learning can
      // also run as a rule-audit pass over tabs already inside rule groups.
      shouldRunPass2 = aiEngine !== "off" &&
        (isFreshLike ? tabs.length > 0 : unmatched.length > 0 || titleAuditGroups.length > 0);

      // 6c. Order unsorted tabs to the top and keep the sidebar scrolled to the
      // wand progress bar BEFORE Pass 2 starts so users see unsorted tabs at the
      // top and progress in view while Pass 2 runs. Skipped for fresh-like modes
      // so identify-only / fresh-categories never mutate DOM before Pass 2.
      if (!isFreshLike) {
        didMutateDom = orderAndSyncWorkspace(workspaceId, rules, {
          isFreshLike: false,
          didMutateDom,
          settleStage: "pre-pass2 tab-index settle",
          syncColors: !shouldRunPass2 || isRuleOrderSortEnabled(),
        });
        if (didMutateDom) settleTabList("pre-pass2 tab-index settle");
        if (didMutateDom || shouldRunPass2) scrollWorkspaceToTop(workspaceId);
      } else if (didMutateDom || shouldRunPass2) {
        scrollWorkspaceToTop(workspaceId);
      }
      const isTitleAuditOnly = !isFreshLike && unmatched.length === 0 && titleAuditGroups.length > 0;
      const pass1Sorted = (isFreshLike || isTitleAuditOnly) ? 0 : (tabs.length - unmatched.length);
      const isPreviewRun = willRunUsePreviewModal({
        aiEngine,
        isFreshMode,
        isIdentifyOnly,
        newGroupBehavior,
        titleAuditGroups,
      });

      if (shouldRunPass2) {
        activeTracker = createProgressTracker({
          totalTabs: tabs.length,
          pass1Sorted,
          isPreview: isPreviewRun,
          determinate: fillByTabs,
          emit: emitWandProgress,
        });
        if (fillByTabs && pass1Sorted > 0) {
          await activeTracker.animatePass1Fill(signal);
          if (signal.aborted) return;
        } else {
          activeTracker.start();
        }
      } else if (fillByTabs && didMutateDom && pass1Sorted > 0) {
        activeTracker = createProgressTracker({
          totalTabs: pass1Sorted,
          pass1Sorted,
          isPreview: false,
          determinate: true,
          emit: emitWandProgress,
        });
        await activeTracker.animatePass1Fill(signal);
        if (signal.aborted) return;
      }

      if (shouldRunPass2) {
        const inputCount = isFreshLike ? tabs.length : unmatched.length;
        const inputLabel = isFreshLike ? "ALL eligible tab(s)" : "unmatched tab(s)";
        const modeSuffix = isIdentifyOnly ? " (identify-only)" : isFreshMode ? " (fresh-categories)" : "";
        console.log(`${LOG} Pass 2 - running ${aiEngine}${modeSuffix} AI over ${inputCount} ${inputLabel}...`);

        const onProgress = (event) => {
          if (signal.aborted || activeRun !== currentRun) return;
          activeTracker.update(event);
        };
        // Checked only now, so a failed check skips the AI step alone.
        let thinkingBlocker;
        if (aiEngine === "ollama") {
          ({ thinking, blocker: thinkingBlocker } = await resolveCustomThinking(inputCount, signal));
          if (signal.aborted) return;
        }
        const runContext = { workspaceId, signal, onProgress, thinking };
        const ruleNameSet = new Set(rules.map((r) => r.name));
        const liveGroups = collectLiveWorkspaceGroups(workspaceId, ruleNameSet);
        const existingTargets = [...rules, ...liveGroups];

        try {
          let pass2;
          let pass2Failed = false;
          let pass2Declined = false;
          if (aiEngine === "ollama") {
            const host = thinking?.host ?? getOllamaHost();
            const model = thinking?.model ?? getOllamaModel();
            const status = thinkingBlocker ? null : await checkOllamaReady(host, model, signal);
            if (signal.aborted || status?.aborted) {
              console.log(`${LOG} Pass 2 cancelled during Ollama readiness check`);
              return;
            }
            if (!status?.reachable || !status.modelAvailable) {
              if (thinkingBlocker) showToast(thinkingBlocker);
              else reportOllamaError(host, model, status);
              pass2Failed = true;
              pass2 = emptyPlan({ skipped: isFreshMode ? tabs : unmatched, failed: true });
            } else {
              console.debug(`${LOG} Ollama ready at ${normalizeOllamaHost(host)} (model: ${model})`);
              const t0 = performance.now();
              if (isFreshLike) {
                pass2 = await runPass2OllamaFresh(tabs, runContext);
              } else if (unmatched.length === 0) {
                pass2 = emptyPlan();
              } else {
                pass2 = await runPass2Ollama(unmatched, existingTargets, runContext);
                if (!signal.aborted && !pass2?.aborted) applyStickiness(pass2);
              }
              if (signal.aborted || pass2?.aborted) {
                console.log(`${LOG} Pass 2 cancelled during Ollama classification`);
                return;
              }
              if (pass2?.failed) {
                pass2Failed = true;
              }
              console.log(`${LOG} Ollama Pass 2 took ${Math.round(performance.now() - t0)}ms`);
            }
          } else {
            // Local engine. Two sub-paths:
            //   - fresh-categories / identify-only: cluster ALL eligible tabs
            //     into new groups (ignores rules).
            //   - auto-add / transient (or any other value): existing-group fit
            //     PLUS clustering leftovers into new groups (TIDY_FUSION, see
            //     modules/ai.mjs runPass2). The dropdown's choice between
            //     auto-add vs transient feeds getAIExistingBehavior() to decide
            //     whether the rule grows, and applyPass2 honors the same pref
            //     for whether new clusters also become saved rules.
            // Soft cap: very large input sets take real time on the Local engine
            // even with chunking + dedupe. Confirm with the user before running
            // so a 3000-tab workspace doesn't ambush them. Cancellation just
            // produces an empty-plan pass2 result; the outer flow (color sync,
            // settle, etc.) still runs.
            const localInput = isFreshLike ? tabs : unmatched;
            if (localInput.length > CONFIG.AI_LOCAL_CONFIRM_THRESHOLD) {
              const proceed = window.confirm(
                `You have ${localInput.length} ${isFreshLike ? "" : "unmatched "}tabs.\n\n` +
                `Running Built-in AI on this many can take minutes and briefly lag the browser.\n\n` +
                `Continue?`
              );
              if (!proceed) {
                console.log(`${LOG} Pass 2 cancelled by user (soft cap at ${CONFIG.AI_LOCAL_CONFIRM_THRESHOLD})`);
                pass2 = emptyPlan({ skipped: localInput });
                pass2Declined = true;
              }
            }
            if (!pass2Declined) {
              if (isFreshLike) {
                pass2 = await runPass2Fresh(tabs, runContext);
              } else {
                pass2 = await runPass2(unmatched, rules, workspaceId, runContext);
                if (!signal.aborted && !pass2?.aborted) applyStickiness(pass2);
              }
              if (signal.aborted || pass2?.aborted) {
                console.log(`${LOG} Pass 2 cancelled during Local AI classification`);
                return;
              }
              if (pass2?.failed) {
                pass2Failed = true;
              }
            }
          }
          const pass2Ok = Boolean(pass2) && !pass2Declined && !pass2Failed && !pass2.failed && !pass2.aborted && !signal.aborted;
          let modalCancelled = false;

          if (pass2Ok && titleAuditGroups.length > 0) {
            pass2.titleAuditGroups = titleAuditGroups;
          }
          if (pass2Ok && (pass2.assignedToExisting.length > 0 || pass2.newGroups.length > 0 || titleAuditGroups.length > 0)) {
            console.log(`${LOG} Pass 2 plan: ${pass2.assignedToExisting.length} to existing group(s), ${pass2.newGroups.length} new group(s), ${pass2.skipped.length} skipped`);
            if (pass2.assignedToExisting.length > 0) {
              console.table(pass2.assignedToExisting.map((a) => ({
                hostname: a.tabInfo.hostname,
                "→ existing group": a.groupName,
                similarity: a.similarity.toFixed(3),
              })));
            }
            if (pass2.newGroups.length > 0) {
              console.table(pass2.newGroups.map((g) => ({
                "new group": g.name,
                tabs: g.tabs.map((t) => t.hostname).join(", "),
              })));
            }

            // Decide whether to show the preview modal:
            //   - Preview Only (identify-only) → always show (it IS the modal mode);
            //     applies to BOTH engines (local Fresh is hostname-named so the
            //     modal lets the user rename / re-assign before applying)
            //   - Move + Save Domain (existing-group rule growth) → Ollama-only
            //     veto step, unchanged by TIDY_FUSION. For Local, existingBehavior
            //     is DERIVED from the same "auto-add" pref as new-group creation
            //     (see getAIExistingBehavior in rules.mjs) and has always applied
            //     directly without a preview (documented in README.md) — that's
            //     existing, reviewed-rule growth, not a new AI decision, so it
            //     stays silent for Local.
            //   - Preview + Save Rule → show so the user can veto NEW rule/group
            //     creation before it hits the rules table. Historically Ollama-only;
            //     TIDY_FUSION means the local engine can now invent new groups too
            //     (a genuinely new, unreviewed AI decision, unlike existing-group
            //     growth above), so it needs the same veto step — but only when
            //     this run actually produced a new group, so a Local run that only
            //     did existing-group work still applies directly per the
            //     documented behavior above.
            //   - Group Once (either) → no modal (it's just a temp move per user)
            //   - Zen Edit Prompt → no modal (Zen handles per-group via its own edit modal)
            //   - Fresh Rebuild → no modal (no rule mutations happen here)
            let planToApply = pass2;
            let showModal = false;
            let modalReason = "";
            if (isIdentifyOnly) {
              showModal = true;
              modalReason = "Preview Only";
            } else if (!isFreshMode && newGroupBehavior !== "prompt") {
              const existingBehavior = getAIExistingBehavior();
              const flags = [];
              if (aiEngine === "ollama" && existingBehavior === DEFAULT_AI_EXISTING_BEHAVIOR) {
                flags.push("Move + Save Domain");
              }
              if (newGroupBehavior === DEFAULT_AI_NEW_GROUP_BEHAVIOR && (aiEngine === "ollama" || pass2.newGroups.length > 0)) {
                flags.push("Preview + Save Rule");
              }
              if (flags.length > 0) {
                showModal = true;
                modalReason = flags.join(" + ");
              }
            }

            if (titleAuditGroups.length > 0 && aiEngine === "ollama" && !showModal) {
              showModal = true;
              modalReason = "title learning";
            }

            if (showModal) {
              if (titleLearningWanted) {
                const ruleOnlyPlan = {
                  ...pass2,
                  assignedToExisting: (pass2.assignedToExisting || []).filter((a) =>
                    ruleNameSet.has(a.groupName),
                  ),
                };
                pass2.rulePatches = await proposeTitleTermPatches(
                  ruleOnlyPlan,
                  rules,
                  thinking?.host ?? getOllamaHost(),
                  thinking?.model ?? getOllamaModel(),
                  titleLearningMode,
                  runContext,
                );
                if (signal.aborted) {
                  console.log(`${LOG} Pass 2 cancelled during title learning`);
                  return;
                }
                if (pass2.rulePatches.length === 0 && pass2.assignedToExisting.length === 0 && pass2.newGroups.length === 0) {
                  showModal = false;
                  planToApply = null;
                  console.log(`${LOG} title learning audit: no title-rule proposals`);
                }
              }
            }

            if (showModal) {
              console.debug(`${LOG} preview modal opening (${modalReason}) - user must confirm before applying`);
              setWandProgressState(getWorkspaceElement(workspaceId), null);
              planToApply = await showPreviewModal({
                plan: pass2,
                rules,
                liveGroupNames: liveGroups.map((g) => g.name),
                existingBehavior: getAIExistingBehavior(),
                newGroupBehavior,
                signal,
                // "Re-assign to new" - open-ended clustering for pending tabs.
                // Always uses a fresh classifier so the model isn't biased by
                // existing-rule context (the user explicitly wants NEW). Routes
                // to whichever engine the user picked.
                onReassignToNew: (pendingTabs) => withReassignProgress(pendingTabs, async (reassignContext) => {
                  const r = aiEngine === "local"
                    ? await runPass2Fresh(pendingTabs, reassignContext)
                    : await runPass2OllamaFresh(pendingTabs, reassignContext);
                  // A failed or cancelled Ollama run already toasted (or was cancelled):
                  // null keeps the preview and the pending selection for a retry.
                  if (aiEngine !== "local" && (r.failed || r.aborted)) return null;
                  return { newGroups: r.newGroups, skipped: r.skipped, mergeFailed: r.mergeFailed };
                }),
                // "Re-assign to planned" - constrained-vocabulary classification.
                // Treats each kept bucket (new group or existing-target) as a
                // fake rule whose domains are its tabs' hostnames, then runs
                // Phase-3-style classification into one of those names.
                // Ollama-only: classifyExistingGroupsBatch always talks to the
                // Ollama daemon, regardless of which engine produced the plan
                // being previewed. Gate it like onAssignToExisting below:
                // undefined disables the button.
                onAssignToPlanned: aiEngine === "ollama" ? (pendingTabs, keptBuckets) =>
                  withReassignProgress(pendingTabs, (reassignContext) => {
                    const fakeRules = keptBuckets.map((g) => ({
                      name: g.name,
                      domains: [...new Set(g.tabs.map((t) => t.hostname).filter((h) => h))],
                    }));
                    return classifyIntoRuleBuckets(pendingTabs, fakeRules, reassignContext);
                  }) : undefined,
                // "Re-assign to existing" - classifies pending tabs against the
                // user's saved rules and live workspace groups, regardless of
                // what's currently kept in the modal. Ollama-only; undefined disables the button.
                onAssignToExisting: aiEngine === "ollama" && existingTargets.length > 0
                  ? (pendingTabs) => withReassignProgress(pendingTabs, (reassignContext) =>
                      classifyIntoRuleBuckets(pendingTabs, existingTargets, reassignContext),
                    )
                  : undefined,
              });
              if (signal.aborted) {
                console.log(`${LOG} ${modalReason}: cancelled by stop button - no changes applied`);
                return;
              }
              if (planToApply === null) {
                modalCancelled = true;
                console.log(`${LOG} ${modalReason}: user cancelled — no changes applied`);
              }
            }

            if (signal.aborted || pass2?.aborted) return;
            if (planToApply) {
              if (showModal) {
                planToApply = filterPlanForLiveTabs(planToApply, workspaceId);
              } else if (planToApply.mergeFailed) {
                showToast(MERGE_FAILED_NOTE);
              }
              if (isFreshLike) applyDeferredTidy();
              const ai = applyPass2(planToApply, workspaceId, rules);
              if (showModal) {
                appliedViaModal = true;
              }
              if (ai.movedToExisting > 0 || ai.newGroupsCreated > 0) {
                didMutateDom = true;
              }
              if (ai.rulesGrown > 0 || ai.titleTermsGrown > 0 || ai.newRulesCreated > 0) {
                rules = readRulesPref() || rules;
              }
              console.log(`${LOG} Pass 2 applied: ${ai.movedToExisting} tab(s) -> existing groups, ${ai.newGroupsCreated} new group(s), ${ai.rulesGrown} domain rule add(s), ${ai.titleTermsGrown || 0} title term add(s), ${ai.newRulesCreated} new rule(s)`);
              // Tabs the model never answered for stay where they are.
              const unanswered = new Set(pass2.unsorted);
              // Use the filtered plan's skipped list for the post-apply cleanup
              // (in Preview Only, this includes tabs from un-kept groups, which
              // should also get ungrouped from their pre-tidy containers).
              pass2 = planToApply;

              // Fresh Rebuild's contract is "re-org everything", but applyPass2
              // only moves tabs the AI placed, so yank its skipped tabs out to
              // the top or their old groups survive just to hold an orphan.
              // Preview Only is excluded: skipped or excluded tabs stay put.
              if (isFreshMode) {
                const tabsContainer = getWorkspaceTabsContainer(workspaceId);
                if (tabsContainer) {
                  const groupedSkipped = (pass2.skipped || [])
                    .filter((tabInfo) => !unanswered.has(tabInfo) &&
                      isTabStillEligible(tabInfo?._tab, workspaceId, tabInfo?.url))
                    .map((tabInfo) => tabInfo._tab)
                    .filter((tab) => closestFolderGroup(tab));
                  const movedSkipped = moveTabsToTop(groupedSkipped, workspaceId);
                  if (movedSkipped > 0) {
                    didMutateDom = true;
                    console.log(`${LOG} ${newGroupBehavior} mode: ungrouped ${movedSkipped} AI-skipped tab(s) from their previous groups`);
                  }
                }
              }
              // Both fresh-like modes can empty a group by moving its tabs.
              if (isFreshLike) {
                const dropped = dissolveEmptyGroups(workspaceId);
                if (dropped > 0) {
                  didMutateDom = true;
                  console.log(`${LOG} dissolved ${dropped} empty group(s) after re-tidy`);
                }
              }
            }
          } else if (pass2Ok && pass2.skipped.length > 0) {
            console.log(`${LOG} Pass 2: nothing to group (skipped ${pass2.skipped.length} ${inputLabel})`);
          }

          if (pass2Ok && !modalCancelled && !signal.aborted) {
            pass2Succeeded = true;
            // A successful Auto-Tidy that proposed no groups still applies.
            if (isFreshMode && !freshApplied) applyDeferredTidy();
          }
        } catch (e) {
          if (signal.aborted) return;
          console.error(`${LOG} Pass 2 failed:`, e);
        }
      }

      if (signal.aborted) return;

      // 8, 8b, 9. Final ungrouped-to-top, rule-order sort, and styling sync
      // when Pass 2 ran or a fresh-like run applied (non-fresh Pass-1-only runs
      // already finished orderAndSyncWorkspace in step 6c above).
      if (isFreshLike ? freshApplied : shouldRunPass2) {
        didMutateDom = orderAndSyncWorkspace(workspaceId, rules, {
          isFreshLike,
          didMutateDom,
          settleStage: "pre-order tab-index settle",
          syncColors: true,
        });
      }

      // DIAGNOSTIC: detect folder tab-group nesting (ignoring Zen's split-view-group
      // wrappers, which legitimately nest inside folder groups).
      try {
        const allGroups = document.querySelectorAll(FOLDER_GROUP_SELECTOR).length;
        const nestedSelector = `${FOLDER_GROUP_SELECTOR} ${FOLDER_GROUP_SELECTOR}`;
        const nestedGroups = document.querySelectorAll(nestedSelector).length;
        if (nestedGroups > 0) {
          console.warn(`${LOG} ⚠ NESTED TAB-GROUPS DETECTED: ${nestedGroups} group(s) inside other groups (total ${allGroups}). This is the "subgroup" bug — investigating anchor points for gBrowser.addTabGroup.`);
          for (const inner of document.querySelectorAll(nestedSelector)) {
            const parent = closestFolderGroup(inner.parentElement);
            console.warn(`  nested: "${inner.getAttribute("label") || "(unlabeled)"}" inside "${parent?.getAttribute("label") || "(unlabeled)"}"`);
          }
        }
      } catch (e) {
        console.error(`${LOG} nesting diagnostic failed:`, e);
      }

      settleTabList();
      settled = true;
      if (didMutateDom) {
        scrollWorkspaceToTop(workspaceId);
      }
    } finally {
      console.groupEnd();
    }

    if (didMutateDom && !settled) {
      settleTabList();
      settled = true;
    }
    if (didMutateDom && preSnapshot && !undoCommitted) {
      commitUndoSnapshotIfChanged(workspaceId, preSnapshot);
      undoCommitted = true;
    }

    didCompleteWork = (didMutateDom && !shouldRunPass2) || pass2Succeeded;
    if (fillByTabs && didCompleteWork && activeTracker && !signal.aborted && activeRun === currentRun) {
      currentRun.completing = true;
      activeTracker.complete({ applied: appliedViaModal });
      await activeTracker.dwellCompletion(signal);
    }

    console.log(`${LOG} click END`);
  } finally {
    try {
      if (brainstormRulesObserver) Services.prefs.removeObserver(CONFIG.RULES_PREF, brainstormRulesObserver);
      if (didMutateDom && !settled) {
        settleTabList(signal.aborted ? "abort tab-list settle" : "early-return tab-list settle");
        settled = true;
      }
      if (didMutateDom && preSnapshot && !undoCommitted) {
        commitUndoSnapshotIfChanged(workspaceId, preSnapshot);
        undoCommitted = true;
      }
    } finally {
      if (activeRun === currentRun) {
        activeRun = null;
        setWandProgressState(getWorkspaceElement(workspaceId), null);
      }
    }
  }
};
