// Zen Tab Wand — tidy-button click orchestrator.
// Sequences: wiggle → consolidate → load rules → dissolve stale → enumerate tabs
//            → Pass 1 → apply → optional Pass 2 → ungrouped-to-top → rule-order sort → sync colors.

import { CONFIG, FOLDER_GROUP_SELECTOR, LOG, BUILD_VERSION, closestFolderGroup } from "./config.mjs";
// (CONFIG is used inside the click pipeline for thresholds, pref names, and DOM ids.)
import { loadRules, readRulesPref, readSkipDomainsPref, isMinimalStyle, isStrictRulesEnforced, isRuleOrderSortEnabled, getAIEngine, getOllamaHost, getOllamaModel, getAINewGroupBehavior, getAIExistingBehavior, getAITitleLearning } from "./rules.mjs";
import { getEligibleTabs, isTabStillEligible } from "./tabs.mjs";
import {
  applyRuleOrdering,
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
import { runPass1, applyPass1, matchesDomain } from "./pass1.mjs";
import { runPass2, runPass2Fresh, applyPass2, PROGRESS_PHASE } from "./ai.mjs";
import { checkOllamaReady, reportOllamaError, normalizeOllamaHost, runPass2Ollama, runPass2OllamaFresh, classifyExistingGroupsBatch, proposeTitleTermPatches } from "./ollama.mjs";
import { getWorkspaceWandButton, setWandProgressState } from "./browser-ui.mjs";
import {
  DEFAULT_AI_EXISTING_BEHAVIOR,
  DEFAULT_AI_NEW_GROUP_BEHAVIOR,
} from "./ai-engine-fields.mjs";
import { showPreviewModal } from "./preview-modal.mjs";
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

/**
 * Map a pipeline progress event to a `setWandProgressState` descriptor with a
 * phase-aware tooltip that reminds the user clicking again cancels the run.
 * Ollama inference and model loads remain indeterminate; metadata, embedding,
 * and naming switch to determinate ratios when valid counts are provided.
 */
const formatProgressUpdate = (event, tabCount = 0) => {
  const phase = event?.phase || "";
  const completed = Number(event?.completed);
  const total = Number(event?.total);
  const hasRatio =
    !event?.indeterminate &&
    Number.isFinite(completed) &&
    Number.isFinite(total) &&
    total > 0;
  const ratio = hasRatio ? Math.min(1, Math.max(0, completed / total)) : 0;
  const pct = Math.round(ratio * 100);
  const displayCount = hasRatio ? total : tabCount;
  const tabLabel = `${displayCount} ${displayCount === 1 ? "tab" : "tabs"}`;

  switch (phase) {
    case PROGRESS_PHASE.METADATA:
      return hasRatio
        ? {
            active: true,
            indeterminate: false,
            ratio,
            tooltip: `Reading tab metadata (${completed}/${total}) - click to cancel`,
          }
        : {
            active: true,
            indeterminate: true,
            tooltip: "Reading tab metadata... click to cancel",
          };
    case PROGRESS_PHASE.OLLAMA: {
      const rawMsg = typeof event?.message === "string" ? event.message.trim() : "";
      let tooltip = "Classifying tabs with Ollama... click to cancel";
      if (rawMsg) {
        if (/click to cancel/i.test(rawMsg)) {
          tooltip = rawMsg;
        } else {
          tooltip = rawMsg.endsWith("...") ? `${rawMsg} click to cancel` : `${rawMsg} - click to cancel`;
        }
      }
      return {
        active: true,
        indeterminate: true,
        tooltip,
      };
    }
    case PROGRESS_PHASE.MODEL_LOAD:
      return {
        active: true,
        indeterminate: true,
        tooltip: "Loading local AI model... click to cancel",
      };
    case PROGRESS_PHASE.NAMING:
      return hasRatio
        ? {
            active: true,
            indeterminate: false,
            ratio,
            tooltip: `Naming groups (${pct}%) - click to cancel`,
          }
        : {
            active: true,
            indeterminate: true,
            tooltip: "Naming groups... click to cancel",
          };
    case PROGRESS_PHASE.EMBEDDING:
      return hasRatio
        ? {
            active: true,
            indeterminate: false,
            ratio,
            tooltip: `Classifying ${tabLabel} (${pct}%) - click to cancel`,
          }
        : {
            active: true,
            indeterminate: true,
            tooltip: `Classifying ${tabLabel}... click to cancel`,
          };
    default:
      return {
        active: true,
        indeterminate: true,
        tooltip: "Organizing tabs... click to cancel",
      };
  }
};

// Map pending tabs into target rule buckets using Ollama batch classification.
const classifyIntoRuleBuckets = async (pendingTabs, targetRules, runContext) => {
  const assignmentMap = await classifyExistingGroupsBatch(
    pendingTabs,
    targetRules,
    getOllamaHost(),
    getOllamaModel(),
    runContext,
  );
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

const defaultNow = () => globalThis.performance?.now?.() ?? Date.now();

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
      showToast("Cancelled organize in another workspace");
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
  const currentRun = { workspaceId, controller, startedAt: clickTime, cancelling: false };
  activeRun = currentRun;

  let didMutateDom = false;
  let settled = false;
  const preSnapshot = captureWorkspaceSnapshot(workspaceId);

  try {
    console.log(`${LOG} click START - v${BUILD_VERSION}`);

    // 1. Merge any duplicate-name groups before lookups assume uniqueness.
    const consolidation = consolidateDuplicateGroups(workspaceId);
    if (consolidation.mergedLabels > 0 || consolidation.tabsMoved > 0) {
      didMutateDom = true;
    }
    if (consolidation.mergedLabels > 0) {
      console.log(`${LOG} pre-pass consolidation: merged ${consolidation.mergedLabels} duplicate label(s), moved ${consolidation.tabsMoved} tab(s)`);
    }

    // 2. Load rules BEFORE the stale-group sweep so we know which group names are valid.
    let rules = await loadRules();
    if (signal.aborted) return;

    // 3. Dissolve groups whose names don't match any current rule.
    const dissolution = dissolveStaleGroups(workspaceId, rules);
    if (dissolution.dissolved > 0 || dissolution.ungrouped > 0) {
      didMutateDom = true;
    }
    if (dissolution.dissolved > 0) {
      console.log(`${LOG} dissolved ${dissolution.dissolved} stale group(s), ungrouped ${dissolution.ungrouped} tab(s)`);
    }

    // 4. Enumerate eligible tabs (post-dissolution state) using the workspace
    // captured at click start so a mid-load workspace switch cannot swap targets.
    const allTabs = getEligibleTabs(workspaceId).tabs;
    if (allTabs.length === 0) {
      console.log(`${LOG} no eligible tabs in workspace ${workspaceId}`);
      return;
    }

    // 4b. Handle skip-domains. Tabs whose hostname matches any skip pattern get
    // ejected from any current group and parked at the top of the workspace,
    // then excluded from the rest of the pipeline (Pass 1 + Pass 2). The skip
    // list is authoritative — re-applied on every click, so manually moving a
    // skipped tab into a group is reverted on the next tidy.
    const skipPatterns = readSkipDomainsPref();
    let tabs = allTabs;
    if (skipPatterns.length > 0) {
      const skipped = allTabs.filter((t) =>
        skipPatterns.some((p) => matchesDomain(t.hostname, p))
      );
      if (skipped.length > 0) {
        const moved = moveTabsToTop(skipped.map((s) => s._tab), workspaceId);
        if (moved > 0) didMutateDom = true;
        console.log(`${LOG} skip-domains: parked ${moved} tab(s) at the top of the workspace`);
        const skippedSet = new Set(skipped);
        tabs = allTabs.filter((t) => !skippedSet.has(t));
      }
    }
    if (tabs.length === 0) {
      console.log(`${LOG} no non-skipped eligible tabs in workspace ${workspaceId}`);
      return;
    }

    // 5. Pass 1 matching + diagnostic logging.
    const { assignments, byGroup, unmatched, alreadyCorrect } = runPass1(tabs, rules);

    // Read AI engine + new-group behavior up-front so the Pass 1 diagnostic table
    // below can show the action that would follow given the current mode.
    const aiEngine = getAIEngine();
    // Read the new-group behavior for any AI engine. Local supports ALL of
    // these now, not just fresh-categories / identify-only: TIDY_FUSION
    // (modules/ai.mjs) lets the local engine cluster leftover tabs into new
    // groups too, so "auto-add" / "prompt" / "transient" are no longer
    // Ollama-only semantics — see the showModal gating (still engine-aware:
    // Local's existing-group rule growth stays silent per README.md, only
    // actual new-group creation gets the preview) and the stickiness filter
    // (fully engine-agnostic) below.
    const newGroupBehavior = aiEngine !== "off" ? getAINewGroupBehavior() : "";
    const isFreshMode = newGroupBehavior === "fresh-categories";
    const isIdentifyOnly = newGroupBehavior === "identify-only";
    // Both fresh and identify-only reclassify ALL tabs and bypass Pass 1's apply.
    // Identify-only also gates the apply step on user confirmation via modal.
    const isFreshLike = isFreshMode || isIdentifyOnly;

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
          const candidates = unmatched.filter(
            (t) => t.currentGroup && isTabStillEligible(t._tab, workspaceId, t.url),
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

      // 7. Pass 2 (AI). Fresh-like modes run even when unmatched is empty — they
      // see ALL tabs and may re-cluster rule-matched ones. Other modes only fire
      // when there's something Pass 1 couldn't place. Ollama title learning can
      // also run as a rule-audit pass over tabs already inside rule groups.
      const shouldRunPass2 = aiEngine !== "off" &&
        (isFreshLike ? tabs.length > 0 : unmatched.length > 0 || titleAuditGroups.length > 0);
      if (shouldRunPass2) {
        const inputCount = isFreshLike ? tabs.length : unmatched.length;
        const inputLabel = isFreshLike ? "ALL eligible tab(s)" : "unmatched tab(s)";
        const modeSuffix = isIdentifyOnly ? " (identify-only)" : isFreshMode ? " (fresh-categories)" : "";
        console.log(`${LOG} Pass 2 - running ${aiEngine}${modeSuffix} AI over ${inputCount} ${inputLabel}...`);

        const onProgress = (event) => {
          if (signal.aborted || activeRun !== currentRun) return;
          setWandProgressState(
            getWorkspaceElement(workspaceId),
            formatProgressUpdate(event, inputCount),
          );
        };
        const runContext = { workspaceId, signal, onProgress };

        setWandProgressState(
          getWorkspaceElement(workspaceId),
          formatProgressUpdate(
            { phase: aiEngine === "ollama" ? PROGRESS_PHASE.OLLAMA : PROGRESS_PHASE.EMBEDDING },
            inputCount,
          ),
        );

        try {
          let pass2;
          if (aiEngine === "ollama") {
            const host = getOllamaHost();
            const model = getOllamaModel();
            const status = await checkOllamaReady(host, model, signal);
            if (signal.aborted || status?.aborted) {
              console.log(`${LOG} Pass 2 cancelled during Ollama readiness check`);
              return;
            }
            if (!status.reachable || !status.modelAvailable) {
              reportOllamaError(host, model, status);
              pass2 = { assignedToExisting: [], newGroups: [], skipped: isFreshMode ? tabs : unmatched };
            } else {
              console.debug(`${LOG} Ollama ready at ${normalizeOllamaHost(host)} (model: ${model})`);
              const t0 = performance.now();
              if (isFreshLike) {
                pass2 = await runPass2OllamaFresh(tabs, runContext);
              } else if (unmatched.length === 0) {
                pass2 = { assignedToExisting: [], newGroups: [], skipped: [] };
              } else {
                pass2 = await runPass2Ollama(unmatched, rules, runContext);
                if (!signal.aborted && !pass2?.aborted) applyStickiness(pass2);
              }
              if (signal.aborted || pass2?.aborted) {
                console.log(`${LOG} Pass 2 cancelled during Ollama classification`);
                return;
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
            let cancelled = false;
            if (localInput.length > CONFIG.AI_LOCAL_CONFIRM_THRESHOLD) {
              const proceed = window.confirm(
                `You have ${localInput.length} ${isFreshLike ? "" : "unmatched "}tabs.\n\n` +
                `Running the Local AI on this many can take minutes and briefly lag the browser.\n\n` +
                `Continue?`
              );
              if (!proceed) {
                console.log(`${LOG} Pass 2 cancelled by user (soft cap at ${CONFIG.AI_LOCAL_CONFIRM_THRESHOLD})`);
                pass2 = { assignedToExisting: [], newGroups: [], skipped: localInput };
                cancelled = true;
              }
            }
            if (!cancelled) {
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
            }
          }
          if (titleAuditGroups.length > 0) {
            pass2.titleAuditGroups = titleAuditGroups;
          }
          if (pass2.assignedToExisting.length > 0 || pass2.newGroups.length > 0 || titleAuditGroups.length > 0) {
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
                pass2.rulePatches = await proposeTitleTermPatches(
                  pass2,
                  rules,
                  getOllamaHost(),
                  getOllamaModel(),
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
              console.debug(`${LOG} preview modal opening (${modalReason}) — user must confirm before applying`);
              planToApply = await showPreviewModal({
                plan: pass2,
                signal,
                // "Re-assign to new" — open-ended clustering for pending tabs.
                // Always uses a fresh classifier so the model isn't biased by
                // existing-rule context (the user explicitly wants NEW). Routes
                // to whichever engine the user picked.
                onReassignToNew: async (pendingTabs) => {
                  const r = aiEngine === "local"
                    ? await runPass2Fresh(pendingTabs, runContext)
                    : await runPass2OllamaFresh(pendingTabs, runContext);
                  return { newGroups: r.newGroups, skipped: r.skipped };
                },
                // "Re-assign to planned" — constrained-vocabulary classification.
                // Treats each kept bucket (new group or existing-target) as a
                // fake rule whose domains are its tabs' hostnames, then runs
                // Phase-3-style classification into one of those names.
                // Ollama-only: classifyExistingGroupsBatch always talks to the
                // Ollama daemon, regardless of which engine produced the plan
                // being previewed. Before TIDY_FUSION, Local could never reach
                // this modal outside identify-only (which Local's settings UI
                // doesn't even offer — see AI_NEW_GROUP_OPTIONS in prefs-ui.mjs),
                // so this being unconditional was harmless dead code for Local.
                // Now that Local's default "auto-add" can open this same modal
                // for a genuine new-group preview, leaving it unconditional
                // would silently try to reach Ollama for a Local-engine user —
                // failing quietly (runWithSpinner swallows the rejection) if
                // Ollama isn't installed/running, or using an engine the user
                // never selected if it happens to be. Gate it like
                // onAssignToExisting below: undefined disables the button.
                onAssignToPlanned: aiEngine === "ollama" ? async (pendingTabs, keptBuckets) => {
                  const fakeRules = keptBuckets.map((g) => ({
                    name: g.name,
                    domains: [...new Set(g.tabs.map((t) => t.hostname).filter((h) => h))],
                  }));
                  return classifyIntoRuleBuckets(pendingTabs, fakeRules, runContext);
                } : undefined,
                // "Re-assign to existing" — classifies pending tabs against the
                // user's full rules table, regardless of what's currently kept
                // in the modal. Lets the user route a tab into any rule-named
                // group (e.g., "Dev") that the AI didn't propose this run.
                // Ollama-only for the same reason as onAssignToPlanned above —
                // classifyExistingGroupsBatch is an Ollama call regardless of
                // aiEngine. The callback is only provided when rules exist AND
                // the engine is Ollama — modal disables the button when undefined.
                onAssignToExisting: aiEngine === "ollama" && rules.length > 0
                  ? (pendingTabs) => classifyIntoRuleBuckets(pendingTabs, rules, runContext)
                  : undefined,
              });
              if (signal.aborted) {
                console.log(`${LOG} ${modalReason}: cancelled by stop button - no changes applied`);
                return;
              }
              if (planToApply === null) {
                console.log(`${LOG} ${modalReason}: user cancelled — no changes applied`);
              }
            }

            if (signal.aborted || pass2?.aborted) return;
            if (planToApply) {
              if (showModal) {
                planToApply = filterPlanForLiveTabs(planToApply, workspaceId);
              }
              const ai = applyPass2(planToApply, workspaceId, rules);
              if (ai.movedToExisting > 0 || ai.newGroupsCreated > 0) {
                didMutateDom = true;
              }
              if (ai.rulesGrown > 0 || ai.titleTermsGrown > 0 || ai.newRulesCreated > 0) {
                rules = readRulesPref() || rules;
              }
              console.log(`${LOG} Pass 2 applied: ${ai.movedToExisting} tab(s) -> existing groups, ${ai.newGroupsCreated} new group(s), ${ai.rulesGrown} domain rule add(s), ${ai.titleTermsGrown || 0} title term add(s), ${ai.newRulesCreated} new rule(s)`);
              // Use the filtered plan's skipped list for the post-apply cleanup
              // (in Preview Only, this includes tabs from un-kept groups, which
              // should also get ungrouped from their pre-tidy containers).
              pass2 = planToApply;

              // Fresh-like cleanup: AI's contract is "re-org everything", but
              // applyPass2 only moves tabs AI explicitly placed. Skipped tabs
              // (singletons dropped, "skipped" picks) would stay in their pre-tidy
              // groups, leaving e.g. Google Utils alive just to hold one orphan.
              // Yank them out to workspace top, then dissolveEmptyGroups can
              // remove the newly-emptied containers.
              if (isFreshLike) {
                const tabsContainer = getWorkspaceTabsContainer(workspaceId);
                if (tabsContainer) {
                  const groupedSkipped = (pass2.skipped || [])
                    .filter((tabInfo) => isTabStillEligible(tabInfo?._tab, workspaceId, tabInfo?.url))
                    .map((tabInfo) => tabInfo._tab)
                    .filter((tab) => closestFolderGroup(tab));
                  const movedSkipped = moveTabsToTop(groupedSkipped, workspaceId);
                  if (movedSkipped > 0) {
                    didMutateDom = true;
                    console.log(`${LOG} ${newGroupBehavior} mode: ungrouped ${movedSkipped} AI-skipped tab(s) from their previous groups`);
                  }
                }
                const dropped = dissolveEmptyGroups(workspaceId);
                if (dropped > 0) {
                  didMutateDom = true;
                  console.log(`${LOG} dissolved ${dropped} empty group(s) after re-tidy`);
                }
              }
            }
          } else if (pass2.skipped.length > 0) {
            console.log(`${LOG} Pass 2: nothing to group (skipped ${pass2.skipped.length} ${inputLabel})`);
          }
        } catch (e) {
          if (signal.aborted) return;
          console.error(`${LOG} Pass 2 failed:`, e);
        }
      }

      if (signal.aborted) return;

      // 8. Push any remaining ungrouped tabs to the top of the list.
      const movedUp = moveUngroupedToTop(workspaceId);
      if (movedUp > 0) {
        didMutateDom = true;
        console.log(`${LOG} moved ${movedUp} ungrouped tab(s) to the top of the list`);
      }

      // 8b. Order rule-matched group folders by rule row order and tabs inside
      // each rule group by pill order (skipped in fresh-like modes, which ignore rules).
      if (!isFreshLike && isRuleOrderSortEnabled()) {
        settleTabList("pre-order tab-index settle");
        const ordered = applyRuleOrdering(workspaceId, rules);
        if (ordered.groupsMoved > 0 || ordered.tabsMoved > 0) {
          didMutateDom = true;
          console.log(
            `${LOG} rule-order sort: moved ${ordered.groupsMoved} group(s), reordered ${ordered.tabsMoved} tab(s) across ${ordered.groupsSorted} group(s)`
          );
        }
      }

      // 9. Sync per-rule styling on every rule-matched group (covers groups Pass 1 didn't touch).
      const preColorSnap = !didMutateDom ? captureWorkspaceSnapshot(workspaceId) : null;
      const colored = syncAllGroupColors(workspaceId, rules);
      if (colored > 0) console.log(`${LOG} synced styling on ${colored} group(s) (minimal=${isMinimalStyle()})`);
      if (preColorSnap && colored > 0) {
        const postColorSnap = captureWorkspaceSnapshot(workspaceId);
        if (postColorSnap && postColorSnap.signature !== preColorSnap.signature) {
          didMutateDom = true;
        }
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
    } finally {
      console.groupEnd();
    }

    console.log(`${LOG} click END`);
  } finally {
    try {
      if (didMutateDom && !settled) {
        settleTabList(signal.aborted ? "abort tab-list settle" : "early-return tab-list settle");
      }
      if (didMutateDom && preSnapshot) {
        commitUndoSnapshotIfChanged(workspaceId, preSnapshot);
      }
    } finally {
      if (activeRun === currentRun) {
        activeRun = null;
        setWandProgressState(getWorkspaceElement(workspaceId), null);
      }
    }
  }
};
