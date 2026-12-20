import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  CONFIG,
  PROGRESS_COLOR_PREF,
  PROGRESS_FILL_BY_TABS_PREF,
  PROGRESS_STYLE_PREF,
} from "../modules/config.mjs";
import { findGroupByLabel } from "../modules/groups.mjs";
import { handleOrganizeClick, getActiveRun, resetActiveRunForTests } from "../modules/click-handler.mjs";
import { hasUndoSnapshot, resetUndoSnapshotsForTests } from "../modules/undo.mjs";
import { resetEnginesForTests } from "../modules/ai.mjs";
import {
  PROGRESS_PHASE,
  PROGRESS_STAGE,
  createProgressTracker,
  setProgressTimingsForTests,
  resetProgressTimingsForTests,
} from "../modules/progress-tracker.mjs";
import { createFakeZenEnv } from "./helpers/fake-gbrowser.mjs";
import { installMockServices } from "./helpers/mock-prefs.mjs";

const encoder = new TextEncoder();

const makeNdjsonBody = (lines) =>
  new ReadableStream({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
      }
      controller.close();
    },
  });

const observeWandStates = (btn, onEntry) => {
  const states = [];
  const origSetAttr = btn.setAttribute.bind(btn);
  btn.setAttribute = (name, value) => {
    origSetAttr(name, value);
    if (name === "tooltiptext" && btn.getAttribute("data-zao-progress-state")) {
      const entry = {
        state: btn.getAttribute("data-zao-progress-state"),
        ratio: Number(btn.style.getPropertyValue("--zao-progress-ratio")),
        pct: btn.style.getPropertyValue("--zao-progress-pct"),
        tooltip: value,
      };
      states.push(entry);
      onEntry?.(entry);
    }
  };
  return states;
};

const installOrthogonalLocalEngine = (topicText = "Hobby") => {
  globalThis.ChromeUtils = {
    importESModule: () => ({
      createEngine: async ({ taskName }) => ({
        run: async ({ args }) => {
          if (taskName !== "feature-extraction") return [{ generated_text: topicText }];
          const text = String(args?.[0]?.[0] || "");
          return text.includes("github.com") ? [[[0, 1, 0, 0]]] : [[[1, 0, 0, 0]]];
        },
      }),
    }),
  };
};

const interceptDialogs = (env) => {
  const dialogs = [];
  const origCreate = env.document.createElementNS.bind(env.document);
  env.document.createElementNS = (ns, tag) => {
    const el = origCreate(ns, tag);
    if (tag === "dialog") {
      el.showModal = () => {
        el.open = true;
        dialogs.push(el);
      };
      el.close = () => { el.open = false; };
    }
    el.focus = () => {};
    return el;
  };
  return dialogs;
};

const runAndExpectDwellComplete = async (btn, expectedTooltip) => {
  let completingSeen = false;
  const states = observeWandStates(btn, (entry) => {
    if (entry.ratio === 1 && getActiveRun()?.completing) completingSeen = true;
  });
  const t0 = performance.now();
  await handleOrganizeClick({ now: () => 1000 });
  assert.ok(performance.now() - t0 >= 15);
  assert.equal(completingSeen, true);
  assert.equal(states[states.length - 1].ratio, 1);
  assert.equal(states[states.length - 1].tooltip, expectedTooltip);
  assert.equal(btn.getAttribute("data-zao-progress-state"), null);
  return states;
};

const makeOllamaRouter = (onGenerate) => async (url, opts) =>
  String(url).includes("/api/tags")
    ? { ok: true, json: async () => ({ models: [{ name: "test-model" }] }) }
    : onGenerate(url, opts);

const makeStreamFetch = (payload) => makeOllamaRouter(async () => ({
  ok: true,
  body: makeNdjsonBody([{ response: JSON.stringify(payload), done: true }]),
}));

const seedTabs = (env, specs) => {
  for (const tab of specs) env.addTab("ws-a", tab);
};

const waitForDialog = async (dialogs, count) => {
  while (dialogs.length < count) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return dialogs[count - 1];
};

const FOOD_TABS = [
  { url: "https://github.com/a", title: "GH" },
  { url: "https://pasta.test/", title: "Pasta" },
  { url: "https://bread.test/", title: "Bread" },
];

const installFoodOllamaFetch = (requestBodies = null) => {
  let genCall = 0;
  globalThis.fetch = makeOllamaRouter(async (_url, opts) => {
    if (requestBodies) requestBodies.push(JSON.parse(opts.body));
    genCall++;
    const chunks = genCall === 1
      ? [{ response: '{"0":"Cooking",', done: false }, { response: '"1":"Baking"}', done: true }]
      : [{ response: '{"Cooking":"Food",', done: false }, { response: '"Baking":"Food"}', done: true }];
    return { ok: true, body: makeNdjsonBody(chunks) };
  });
};

const setupLocalHobbyRun = (env, prefs, btn) => {
  prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "local");
  installOrthogonalLocalEngine("Hobby");
  seedTabs(env, [
    { url: "https://paint.test/", title: "Watercolor" },
    { url: "https://sketch.test/", title: "Charcoal" },
  ]);
  return observeWandStates(btn);
};

const buildTrackerPrefs = (extraPrefs) => ({
  [CONFIG.AI_ENGINE_PREF]: "ollama",
  [CONFIG.AI_OLLAMA_HOST_PREF]: "http://127.0.0.1:11434",
  [CONFIG.AI_OLLAMA_MODEL_PREF]: "test-model",
  [CONFIG.AI_EXISTING_BEHAVIOR_PREF]: "transient",
  [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "transient",
  [CONFIG.RULES_PREF]: JSON.stringify([{ name: "Dev", domains: ["github.com"], titleTerms: [] }]),
  [PROGRESS_STYLE_PREF]: "solid",
  [PROGRESS_COLOR_PREF]: "#7aa2f7",
  ...extraPrefs,
});

const setupTrackerEnv = (t, extraPrefs = {}, timings = { pass1RapidFillMs: 0, completionDwellMs: 0 }) => {
  setProgressTimingsForTests(timings);
  const env = createFakeZenEnv({ workspaces: ["ws-a"], activeWorkspace: "ws-a" });
  const restoreEnv = env.install();
  const { prefs, restore: restoreServices } = installMockServices(buildTrackerPrefs(extraPrefs));

  const prevFetch = globalThis.fetch;
  const prevChromeUtils = globalThis.ChromeUtils;
  const prevConfirm = globalThis.window.confirm;
  resetEnginesForTests();
  resetUndoSnapshotsForTests();

  t.after(() => {
    resetActiveRunForTests();
    resetProgressTimingsForTests();
    resetEnginesForTests();
    resetUndoSnapshotsForTests();
    globalThis.fetch = prevFetch;
    if (prevChromeUtils === undefined) delete globalThis.ChromeUtils;
    else globalThis.ChromeUtils = prevChromeUtils;
    globalThis.window.confirm = prevConfirm;
    restoreServices();
    restoreEnv();
  });

  return { env, prefs };
};

describe("createProgressTracker state machine", () => {
  it("animates Pass 1 rapid fill and maps prep, main, tail, and complete monotonically", async (t) => {
    t.after(() => resetProgressTimingsForTests());
    setProgressTimingsForTests({ pass1RapidFillMs: 5, completionDwellMs: 0 });

    const emitted = [];
    const tracker = createProgressTracker({
      totalTabs: 5,
      pass1Sorted: 3,
      isPreview: false,
      emit: (state) => emitted.push(state),
    });

    await tracker.animatePass1Fill();
    assert.equal(emitted[0].ratio, 0);
    assert.equal(emitted[0].indeterminate, false);
    assert.equal(emitted[0].tooltip, "Sorting 0 / 5 tabs - click to cancel");
    assert.equal(emitted[1].ratio, 0.6);
    assert.equal(emitted[1].tooltip, "Sorting 3 / 5 tabs - click to cancel");

    // Prep metadata stays determinate inside [0.60, 0.60 + 0.08 * 0.40 = 0.632].
    tracker.update({ phase: PROGRESS_PHASE.METADATA, completed: 1, total: 2 });
    tracker.update({ phase: PROGRESS_PHASE.METADATA, completed: 2, total: 2 });
    const afterMeta = emitted[emitted.length - 1];
    assert.equal(afterMeta.indeterminate, false);
    assert.ok(afterMeta.ratio > 0.6 && afterMeta.ratio <= 0.633);

    // Main classification advances tab count without adding percentage text.
    tracker.update({ phase: PROGRESS_PHASE.OLLAMA, stage: PROGRESS_STAGE.CLASSIFY, completed: 1, total: 2 });
    assert.equal(emitted[emitted.length - 1].tooltip, "Sorting 4 / 5 tabs - click to cancel");
    tracker.update({ phase: PROGRESS_PHASE.OLLAMA, stage: PROGRESS_STAGE.CLASSIFY, completed: 2, total: 2 });
    assert.equal(emitted[emitted.length - 1].tooltip, "Sorting 5 / 5 tabs - click to cancel");

    // Late MODEL_LOAD or indeterminate OLLAMA never drops ratio or flips indeterminate.
    const ratioBeforeLoad = emitted[emitted.length - 1].ratio;
    tracker.update({ phase: PROGRESS_PHASE.MODEL_LOAD, indeterminate: true, message: "Loading topic naming model..." });
    assert.equal(emitted[emitted.length - 1].indeterminate, false);
    assert.equal(emitted[emitted.length - 1].ratio, ratioBeforeLoad);
    assert.equal(emitted[emitted.length - 1].tooltip, "Loading topic naming model - click to cancel");

    // Tail stages map into [0.92, 0.99] of AI span and complete lands on 1.0.
    tracker.update({ phase: PROGRESS_PHASE.OLLAMA, stage: PROGRESS_STAGE.MERGE, completed: 1, total: 2, message: "Merging similar categories..." });
    tracker.update({ phase: PROGRESS_PHASE.OLLAMA, stage: PROGRESS_STAGE.TITLE_LEARNING, completed: 1, total: 1, message: "Proposing title rules..." });
    tracker.complete();

    const final = emitted[emitted.length - 1];
    assert.equal(final.ratio, 1);
    assert.equal(final.tooltip, "Sorted 5 / 5 tabs");
    for (let i = 1; i < emitted.length; i++) {
      assert.equal(emitted[i].indeterminate, false);
      assert.ok(emitted[i].ratio >= emitted[i - 1].ratio);
      assert.equal(/\(\d+%\)/.test(emitted[i].tooltip), false);
    }
  });

  it("keeps existing-group embeddings from inflating tab count and uses Preview wording", () => {
    const emitted = [];
    const tracker = createProgressTracker({
      totalTabs: 3,
      pass1Sorted: 0,
      isPreview: true,
      emit: (state) => emitted.push(state),
    });

    tracker.start();
    assert.equal(emitted[0].ratio, 0);
    assert.equal(emitted[0].tooltip, "Classifying 3 tabs - click to cancel");

    // 3 unmatched tabs + 7 existing-group reference inputs = 10 embedding units total.
    tracker.update({
      phase: PROGRESS_PHASE.EMBEDDING,
      completed: 3,
      total: 10,
      stage: "unmatched",
      tabsCompleted: 3,
      tabsTotal: 3,
    });
    assert.equal(emitted[emitted.length - 1].tooltip, "Classifying 3 / 3 tabs - click to cancel");

    tracker.update({
      phase: PROGRESS_PHASE.EMBEDDING,
      completed: 10,
      total: 10,
      stage: "existing-groups",
      tabsCompleted: 3,
      tabsTotal: 3,
    });
    const afterExisting = emitted[emitted.length - 1];
    assert.equal(afterExisting.tooltip, "Classifying 3 / 3 tabs - click to cancel");
    assert.ok(afterExisting.ratio > 0.9);

    // Coalescing drops duplicate consecutive updates with identical ratioPct and tooltip.
    const countBeforeDup = emitted.length;
    tracker.update({
      phase: PROGRESS_PHASE.EMBEDDING,
      completed: 10,
      total: 10,
      stage: "existing-groups",
      tabsCompleted: 3,
      tabsTotal: 3,
    });
    assert.equal(emitted.length, countBeforeDup);

    tracker.complete();
    assert.equal(emitted[emitted.length - 1].tooltip, "Classified 3 / 3 tabs");
    tracker.complete({ applied: true });
    assert.equal(emitted[emitted.length - 1].tooltip, "Sorted 3 / 3 tabs");
  });

  it("falls back via timeout when requestAnimationFrame never fires", async (t) => {
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancelRaf = globalThis.cancelAnimationFrame;
    const cancelledIds = [];
    globalThis.requestAnimationFrame = () => 42;
    globalThis.cancelAnimationFrame = (id) => cancelledIds.push(id);
    t.after(() => {
      resetProgressTimingsForTests();
      if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = prevRaf;
      if (prevCancelRaf === undefined) delete globalThis.cancelAnimationFrame;
      else globalThis.cancelAnimationFrame = prevCancelRaf;
    });

    setProgressTimingsForTests({ pass1RapidFillMs: 5, completionDwellMs: 0 });
    const emitted = [];
    const tracker = createProgressTracker({
      totalTabs: 4,
      pass1Sorted: 2,
      isPreview: false,
      emit: (state) => emitted.push(state),
    });

    await tracker.animatePass1Fill();
    assert.deepEqual(cancelledIds, [42]);
    assert.equal(emitted[0].ratio, 0);
    assert.equal(emitted[1].ratio, 0.5);
  });

  it("stays indeterminate with coalesced tooltips and no-op fill/complete/dwell when determinate is false", async (t) => {
    const prevRaf = globalThis.requestAnimationFrame;
    let rafCalls = 0;
    globalThis.requestAnimationFrame = () => {
      rafCalls++;
      return 1;
    };
    t.after(() => {
      resetProgressTimingsForTests();
      if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = prevRaf;
    });

    setProgressTimingsForTests({ pass1RapidFillMs: 10, completionDwellMs: 45 });
    const emitted = [];
    const tracker = createProgressTracker({
      totalTabs: 3,
      pass1Sorted: 1,
      isPreview: false,
      determinate: false,
      emit: (state) => emitted.push(state),
    });

    // animatePass1Fill is a strict no-op (no emit, no paint frame).
    await tracker.animatePass1Fill();
    assert.equal(emitted.length, 0);
    assert.equal(rafCalls, 0);

    tracker.start();
    assert.deepEqual(emitted[0], {
      active: true,
      indeterminate: true,
      tooltip: "Sorting 1 / 3 tabs - click to cancel",
    });

    // Duplicate tooltip from prep metadata is coalesced.
    tracker.update({ phase: PROGRESS_PHASE.METADATA, completed: 1, total: 2 });
    assert.equal(emitted.length, 1);

    tracker.update({ phase: PROGRESS_PHASE.OLLAMA, stage: PROGRESS_STAGE.CLASSIFY, completed: 1, total: 2 });
    assert.equal(emitted[emitted.length - 1].tooltip, "Sorting 2 / 3 tabs - click to cancel");

    tracker.update({ phase: PROGRESS_PHASE.MODEL_LOAD, indeterminate: true, message: "Loading topic naming model..." });
    assert.equal(emitted[emitted.length - 1].tooltip, "Loading topic naming model - click to cancel");

    tracker.update({ phase: PROGRESS_PHASE.OLLAMA, stage: PROGRESS_STAGE.MERGE, completed: 1, total: 1, message: "Merging similar categories..." });
    const countBeforeDup = emitted.length;
    tracker.update({ phase: PROGRESS_PHASE.OLLAMA, stage: PROGRESS_STAGE.MERGE, completed: 1, total: 1, message: "Merging similar categories..." });
    assert.equal(emitted.length, countBeforeDup);

    // complete() and dwellCompletion() are no-ops in indeterminate mode.
    tracker.complete();
    assert.equal(emitted.length, countBeforeDup);
    const t0 = performance.now();
    await tracker.dwellCompletion();
    assert.ok(performance.now() - t0 < 25);

    for (const entry of emitted) {
      assert.equal(entry.indeterminate, true);
      assert.equal(entry.ratio, undefined);
    }
  });
});

describe("handleOrganizeClick progress lifecycle", () => {
  it("runs Pass-1-only rapid fill when tabs move and does not flash a bar when 0 tabs move", async (t) => {
    const { env } = setupTrackerEnv(t, { [CONFIG.AI_ENGINE_PREF]: "off" });
    env.addTab("ws-a", { url: "https://github.com/org/repo", title: "Repo" });
    const btn = env.getWandButton("ws-a");

    // First click moves the tab into Dev -> rapid fill 0% -> 100% -> Sorted 1 / 1 tab.
    const firstStates = observeWandStates(btn);
    await handleOrganizeClick({ now: () => 1000 });
    assert.ok(firstStates.length >= 2);
    assert.equal(firstStates[0].ratio, 0);
    assert.equal(firstStates[firstStates.length - 1].ratio, 1);
    assert.equal(firstStates[firstStates.length - 1].tooltip, "Sorted 1 / 1 tab");

    // Second click has 0 moves -> must not flash any progress bar.
    const secondStates = observeWandStates(btn);
    await handleOrganizeClick({ now: () => 2000 });
    assert.deepEqual(secondStates, []);
  });

  it("streams Ollama NDJSON updates monotonically and emits topic-model load label for Local AI", async (t) => {
    const { env, prefs } = setupTrackerEnv(t);
    seedTabs(env, FOOD_TABS);
    const btn = env.getWandButton("ws-a");
    const states = observeWandStates(btn);
    installFoodOllamaFetch();

    await handleOrganizeClick({ now: () => 1000 });
    assert.ok(findGroupByLabel("Food", "ws-a"));
    assert.ok(states.some((s) => s.tooltip === "Sorting 1 / 3 tabs - click to cancel"));
    assert.ok(states.some((s) => s.tooltip === "Sorting 2 / 3 tabs - click to cancel"));
    assert.ok(states.some((s) => s.tooltip === "Sorting 3 / 3 tabs - click to cancel"));
    assert.equal(states[states.length - 1].ratio, 1);
    assert.equal(states[states.length - 1].tooltip, "Sorted 3 / 3 tabs");
    for (let i = 1; i < states.length; i++) {
      assert.equal(states[i].state, "determinate");
      assert.ok(states[i].ratio >= states[i - 1].ratio);
    }

    // Local AI cold topic-model load emits "Loading topic naming model - click to cancel"
    // without dropping high-water ratio. Return orthogonal embeddings for Dev vs new tabs
    // so the new tabs form a fresh cluster that invokes topic naming.
    const localStates = setupLocalHobbyRun(env, prefs, btn);
    await handleOrganizeClick({ now: () => 2000 });
    assert.ok(localStates.some((s) => s.tooltip === "Loading topic naming model - click to cancel"));
    for (let i = 1; i < localStates.length; i++) {
      assert.ok(localStates[i].ratio >= localStates[i - 1].ratio);
    }
  });

  it("never calls complete() on Ollama unreachable, pass2.failed, or declined Local confirm", async (t) => {
    const { env, prefs } = setupTrackerEnv(t);
    env.addTab("ws-a", { url: "https://unmatched.test/", title: "Solo" });
    const btn = env.getWandButton("ws-a");

    // 1. Ollama unreachable -> no 100% completion state.
    globalThis.fetch = async () => {
      throw new Error("ECONNREFUSED");
    };
    const unreachableStates = observeWandStates(btn);
    await handleOrganizeClick({ now: () => 1000 });
    assert.equal(unreachableStates.some((s) => s.ratio === 1), false);

    // 2. Ollama generate fails (pass2.failed) -> no 100% completion state.
    globalThis.fetch = makeOllamaRouter(async () => ({
      ok: false,
      status: 500,
      text: async () => "boom",
    }));
    const failedStates = observeWandStates(btn);
    await handleOrganizeClick({ now: () => 2000 });
    assert.equal(failedStates.some((s) => s.ratio === 1), false);

    // 3. Local AI soft-cap confirm declined -> no 100% completion state.
    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "local");
    const origThreshold = CONFIG.AI_LOCAL_CONFIRM_THRESHOLD;
    CONFIG.AI_LOCAL_CONFIRM_THRESHOLD = 0;
    t.after(() => {
      CONFIG.AI_LOCAL_CONFIRM_THRESHOLD = origThreshold;
    });
    globalThis.window.confirm = () => false;
    const declinedStates = observeWandStates(btn);
    await handleOrganizeClick({ now: () => 3000 });
    assert.equal(declinedStates.some((s) => s.ratio === 1), false);
  });

  it("holds 100% during non-zero completion dwell and silently ignores stray clicks", async (t) => {
    const { env } = setupTrackerEnv(
      t,
      { [CONFIG.AI_ENGINE_PREF]: "off" },
      { pass1RapidFillMs: 0, completionDwellMs: 45 },
    );
    env.addTab("ws-a", { url: "https://github.com/org/repo", title: "Repo" });
    const btn = env.getWandButton("ws-a");

    let strayClickDuringDwell = false;
    const origSetAttr = btn.setAttribute.bind(btn);
    btn.setAttribute = (name, value) => {
      origSetAttr(name, value);
      if (name === "tooltiptext" && value === "Sorted 1 / 1 tab" && !strayClickDuringDwell) {
        strayClickDuringDwell = true;
        const runDuringDwell = getActiveRun();
        assert.ok(runDuringDwell);
        assert.equal(runDuringDwell.completing, true);
        // Undo snapshot must already be committed before the completion dwell runs.
        assert.equal(hasUndoSnapshot("ws-a"), true);
        // Click past the 400ms grace window while completing: must NOT cancel or start a second run.
        handleOrganizeClick({ now: () => 2000 });
        assert.equal(runDuringDwell.cancelling, false);
        assert.equal(runDuringDwell.controller.signal.aborted, false);
      }
    };

    const t0 = performance.now();
    await handleOrganizeClick({ now: () => 1000 });
    const elapsed = performance.now() - t0;

    assert.equal(strayClickDuringDwell, true);
    assert.ok(elapsed >= 35, `expected dwell >= 35ms, got ${elapsed}ms`);
    assert.equal(getActiveRun(), null);
    assert.equal(btn.getAttribute("data-zao-progress-state"), null);
  });

  it("clears wand while Preview Modal is open, scopes Re-assign progress, and skips complete on modal cancel", async (t) => {
    const { env } = setupTrackerEnv(t, {
      [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "identify-only",
    });
    seedTabs(env, [
      { url: "https://alpha.test/", title: "Alpha" },
      { url: "https://beta.test/", title: "Beta" },
    ]);
    const btn = env.getWandButton("ws-a");

    // Intercept the modal dialog creation so we can inspect wand state while open,
    // click Re-assign, and then either Cancel or Apply deterministically.
    const dialogs = interceptDialogs(env);

    // 1. Open Preview Modal, verify wand is cleared, skip group, trigger Re-assign, then Cancel -> no complete().
    globalThis.fetch = makeStreamFetch({ 0: "Research", 1: "Research" });
    const statesCancel = observeWandStates(btn);
    const cancelRun = handleOrganizeClick({ now: () => 1000 });

    const dialog1 = await waitForDialog(dialogs, 1);
    assert.equal(btn.getAttribute("data-zao-progress-state"), null);

    // Toggle the first group card to skipped so Re-assign buttons enable, then click "Re-assign to existing".
    const groupCard = dialog1.querySelector('[role="button"]');
    assert.ok(groupCard);
    groupCard.dispatchEvent({ type: "click", target: groupCard });

    const countBeforeReassign = statesCancel.length;
    globalThis.fetch = makeStreamFetch({ 0: "Dev", 1: "Dev" });
    const buttons = dialog1.querySelectorAll("button");
    const reassignExistingBtn = buttons.find((b) => /Re-assign to existing/i.test(b.textContent || ""));
    assert.ok(reassignExistingBtn);
    reassignExistingBtn.dispatchEvent({ type: "click", target: reassignExistingBtn });
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Scoped Re-assign ran progress for pending tabs and cleared wand back to idle while modal stayed open.
    assert.ok(statesCancel.length > countBeforeReassign);
    const reassignStates = statesCancel.slice(countBeforeReassign);
    assert.ok(reassignStates.some((s) => s.tooltip.includes("Classifying")));
    assert.equal(btn.getAttribute("data-zao-progress-state"), null);

    // Click Cancel on the modal: complete() must NOT fire.
    const cancelBtn = buttons.find((b) => /^Cancel$/i.test(b.textContent || ""));
    assert.ok(cancelBtn);
    cancelBtn.dispatchEvent({ type: "click", target: cancelBtn });
    await cancelRun;
    assert.equal(statesCancel.some((s) => s.ratio === 1), false);

    // 2. Open Preview Modal again and click Apply -> complete() DOES fire with "Sorted 2 / 2 tabs".
    globalThis.fetch = makeStreamFetch({ 0: "Research", 1: "Research" });
    const statesApply = observeWandStates(btn);
    const applyRun = handleOrganizeClick({ now: () => 2000 });

    while (dialogs.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const dialog2 = dialogs[1];
    assert.equal(btn.getAttribute("data-zao-progress-state"), null);
    const applyBtn = dialog2.querySelectorAll("button").find((b) => /^Apply$/i.test(b.textContent || ""));
    assert.ok(applyBtn);
    applyBtn.dispatchEvent({ type: "click", target: applyBtn });
    await applyRun;

    assert.equal(statesApply[statesApply.length - 1].ratio, 1);
    assert.equal(statesApply[statesApply.length - 1].tooltip, "Sorted 2 / 2 tabs");
    assert.ok(findGroupByLabel("Research", "ws-a"));
  });

  it("skips title-learning and Preview Modal when Ollama is unreachable or Pass 2 fails", async (t) => {
    const { env } = setupTrackerEnv(t, {
      [CONFIG.AI_EXISTING_BEHAVIOR_PREF]: "auto-add",
      [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "auto-add",
      [CONFIG.AI_TITLE_LEARNING_PREF]: "review-save-simple",
    });
    env.addTab("ws-a", { url: "https://github.com/org/repo-a", title: "Widget Engine Docs" });
    env.addTab("ws-a", { url: "https://github.com/org/repo-b", title: "Widget Engine Guide" });
    env.addTab("ws-a", { url: "https://unmatched.test/", title: "Solo" });
    const btn = env.getWandButton("ws-a");
    const dialogs = interceptDialogs(env);

    // 1. Ollama unreachable -> /api/generate never called, modal never opened, ratio stays below 94%.
    let generateCalls = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes("/api/generate")) generateCalls++;
      throw new Error("ECONNREFUSED");
    };
    const deadStates = observeWandStates(btn);
    await handleOrganizeClick({ now: () => 1000 });
    assert.equal(generateCalls, 0);
    assert.equal(dialogs.length, 0);
    assert.equal(deadStates.some((s) => s.ratio >= 0.94), false);

    // 2. runPass2Ollama fails with HTTP 500 -> proposeTitleTermPatches never runs, modal never opens.
    generateCalls = 0;
    globalThis.fetch = makeOllamaRouter(async (url) => {
      if (String(url).includes("/api/generate")) generateCalls++;
      return { ok: false, status: 500, text: async () => "boom" };
    });
    const failedStates = observeWandStates(btn);
    await handleOrganizeClick({ now: () => 2000 });
    assert.equal(generateCalls, 1);
    assert.equal(dialogs.length, 0);
    assert.equal(failedStates.some((s) => s.ratio >= 0.94), false);
  });

  it("reaches 100% and dwells cleanly when Ollama classifies all unmatched tabs as skipped", async (t) => {
    const { env } = setupTrackerEnv(t, {}, { pass1RapidFillMs: 0, completionDwellMs: 25 });
    env.addTab("ws-a", { url: "https://github.com/a", title: "GH A" });
    env.addTab("ws-a", { url: "https://github.com/b", title: "GH B" });
    env.addTab("ws-a", { url: "https://solo.test/", title: "Solo" });

    globalThis.fetch = makeOllamaRouter(async () => ({
      ok: true,
      body: makeNdjsonBody([{ response: '{"0":"skipped"}', done: true }]),
    }));

    await runAndExpectDwellComplete(env.getWandButton("ws-a"), "Sorted 3 / 3 tabs");
  });

  it("reaches 100% and dwells cleanly when Local AI leaves unmatched tabs in skipped", async (t) => {
    const { env } = setupTrackerEnv(
      t,
      { [CONFIG.AI_ENGINE_PREF]: "local" },
      { pass1RapidFillMs: 0, completionDwellMs: 25 },
    );
    env.addTab("ws-a", { url: "https://github.com/a", title: "GH A" });
    env.addTab("ws-a", { url: "https://github.com/b", title: "GH B" });
    env.addTab("ws-a", { url: "https://orphan.test/", title: "Orphan" });
    installOrthogonalLocalEngine();

    await runAndExpectDwellComplete(env.getWandButton("ws-a"), "Sorted 3 / 3 tabs");
  });

  it("emits zero wand progress states and zero dwell on Pass-1-only runs when fill-by-tabs is false", async (t) => {
    const { env } = setupTrackerEnv(
      t,
      { [CONFIG.AI_ENGINE_PREF]: "off", [PROGRESS_FILL_BY_TABS_PREF]: false },
      { pass1RapidFillMs: 10, completionDwellMs: 200 },
    );
    env.addTab("ws-a", { url: "https://github.com/org/repo", title: "Repo" });
    const btn = env.getWandButton("ws-a");
    const states = observeWandStates(btn);

    const t0 = performance.now();
    await handleOrganizeClick({ now: () => 1000 });
    assert.ok(performance.now() - t0 < 120);
    assert.ok(findGroupByLabel("Dev", "ws-a"));
    assert.deepEqual(states, []);
    assert.equal(btn.getAttribute("data-zao-progress-state"), null);
  });

  it("keeps Ollama streaming and Local AI strictly indeterminate with live tooltips and zero dwell when fill-by-tabs is false", async (t) => {
    const { env, prefs } = setupTrackerEnv(
      t,
      { [PROGRESS_FILL_BY_TABS_PREF]: false },
      { pass1RapidFillMs: 10, completionDwellMs: 200 },
    );
    seedTabs(env, FOOD_TABS);
    const btn = env.getWandButton("ws-a");
    const states = observeWandStates(btn);
    const requestBodies = [];
    installFoodOllamaFetch(requestBodies);

    const t0 = performance.now();
    await handleOrganizeClick({ now: () => 1000 });
    assert.ok(performance.now() - t0 < 120);
    assert.ok(findGroupByLabel("Food", "ws-a"));
    assert.ok(requestBodies.length >= 2);
    for (const body of requestBodies) {
      assert.equal(body.stream, true);
      assert.equal(body.think, false);
    }
    for (const step of ["1", "2", "3"]) {
      assert.ok(states.some((s) => s.tooltip === `Sorting ${step} / 3 tabs - click to cancel`));
    }
    for (const s of states) {
      assert.equal(s.state, "indeterminate");
      assert.notEqual(s.ratio, 1);
    }
    assert.equal(btn.getAttribute("data-zao-progress-state"), null);

    // Local AI also stays strictly indeterminate with topic-model tooltip and zero dwell.
    const localStates = setupLocalHobbyRun(env, prefs, btn);
    const t1 = performance.now();
    await handleOrganizeClick({ now: () => 2000 });
    assert.ok(performance.now() - t1 < 120);
    assert.ok(localStates.some((s) => s.tooltip === "Loading topic naming model - click to cancel"));
    for (const s of localStates) {
      assert.equal(s.state, "indeterminate");
      assert.notEqual(s.ratio, 1);
    }
    assert.equal(btn.getAttribute("data-zao-progress-state"), null);
  });

  it("clears wand during Preview Modal, runs Re-assign indeterminate, and finishes Apply with zero dwell when fill-by-tabs is false", async (t) => {
    const { env } = setupTrackerEnv(
      t,
      {
        [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "identify-only",
        [PROGRESS_FILL_BY_TABS_PREF]: false,
      },
      { pass1RapidFillMs: 10, completionDwellMs: 200 },
    );
    seedTabs(env, [
      { url: "https://alpha.test/", title: "Alpha" },
      { url: "https://beta.test/", title: "Beta" },
    ]);
    const btn = env.getWandButton("ws-a");
    const dialogs = interceptDialogs(env);
    const states = observeWandStates(btn);

    globalThis.fetch = makeStreamFetch({ 0: "Research", 1: "Research" });
    const runPromise = handleOrganizeClick({ now: () => 1000 });

    const dialog = await waitForDialog(dialogs, 1);
    assert.equal(btn.getAttribute("data-zao-progress-state"), null);

    // Skip the group and trigger Re-assign to verify indeterminate Re-assign progress.
    const groupCard = dialog.querySelector('[role="button"]');
    groupCard.dispatchEvent({ type: "click", target: groupCard });

    const countBeforeReassign = states.length;
    globalThis.fetch = makeStreamFetch({ 0: "Science", 1: "Science" });
    const buttons = dialog.querySelectorAll("button");
    const reassignBtn = buttons.find((b) => /Re-assign to new/i.test(b.textContent || ""));
    reassignBtn.dispatchEvent({ type: "click", target: reassignBtn });
    await new Promise((resolve) => setTimeout(resolve, 25));

    const reassignStates = states.slice(countBeforeReassign);
    assert.ok(reassignStates.some((s) => s.tooltip.includes("Classifying")));
    for (const s of reassignStates) {
      assert.equal(s.state, "indeterminate");
    }
    assert.equal(btn.getAttribute("data-zao-progress-state"), null);

    const applyBtn = dialog.querySelectorAll("button").find((b) => /^Apply$/i.test(b.textContent || ""));
    const tApply = performance.now();
    applyBtn.dispatchEvent({ type: "click", target: applyBtn });
    await runPromise;
    assert.ok(performance.now() - tApply < 120);
    assert.equal(btn.getAttribute("data-zao-progress-state"), null);
    for (const s of states) {
      assert.equal(s.state, "indeterminate");
      assert.notEqual(s.ratio, 1);
    }
    assert.ok(findGroupByLabel("Science", "ws-a"));
  });
});
