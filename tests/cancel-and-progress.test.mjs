import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { CONFIG, PROGRESS_COLOR_PREF, PROGRESS_STYLE_PREF } from "../modules/config.mjs";
import { findGroupByLabel } from "../modules/groups.mjs";
import { handleOrganizeClick, getActiveRun, resetActiveRunForTests } from "../modules/click-handler.mjs";
import { setProgressTimingsForTests, resetProgressTimingsForTests } from "../modules/progress-tracker.mjs";
import { checkOllamaReady, ollamaGenerateJson, reportOllamaError } from "../modules/ollama-transport.mjs";
import { runPass2Ollama, runPass2OllamaFresh } from "../modules/ollama.mjs";
import { embedBatch, runPass2, runPass2Fresh, PROGRESS_PHASE, resetEnginesForTests } from "../modules/ai.mjs";
import { showPreviewModal } from "../modules/preview-modal.mjs";
import { createFakeZenEnv } from "./helpers/fake-gbrowser.mjs";
import { installMockServices } from "./helpers/mock-prefs.mjs";

const createDeferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const makeAbortError = (msg = "Aborted") => {
  const err = new Error(msg);
  err.name = "AbortError";
  return err;
};

const installToastSpy = (t) => {
  const toasts = [];
  const hadManager = Object.prototype.hasOwnProperty.call(globalThis, "gZenUIManager");
  const prevManager = globalThis.gZenUIManager;
  const hadCc = Object.prototype.hasOwnProperty.call(globalThis, "Cc");
  const prevCc = globalThis.Cc;
  const hadCi = Object.prototype.hasOwnProperty.call(globalThis, "Ci");
  const prevCi = globalThis.Ci;

  globalThis.gZenUIManager = { showToast: () => {} };
  globalThis.Ci = { nsIAlertsService: "nsIAlertsService" };
  globalThis.Cc = {
    "@mozilla.org/alerts-service;1": {
      getService: () => ({
        showAlertNotification: (_icon, _title, message) => {
          toasts.push(message);
        },
      }),
    },
  };

  t.after(() => {
    if (hadManager) globalThis.gZenUIManager = prevManager;
    else delete globalThis.gZenUIManager;
    if (hadCc) globalThis.Cc = prevCc;
    else delete globalThis.Cc;
    if (hadCi) globalThis.Ci = prevCi;
    else delete globalThis.Ci;
  });

  return toasts;
};

const waitForAbortFetch = (_url, opts = {}) =>
  new Promise((_resolve, reject) => {
    opts.signal?.addEventListener("abort", () => reject(makeAbortError()), { once: true });
  });

const makeOllamaFetch = (onGenerate) => async (url, opts = {}) => {
  if (String(url).includes("/api/tags")) {
    return { ok: true, json: async () => ({ models: [{ name: "test-model" }] }) };
  }
  return onGenerate(url, opts);
};

const makeTwoStepOllamaFetch = (firstResponse, secondResponse) => {
  let genCount = 0;
  return makeOllamaFetch(async () => {
    genCount++;
    const payload = genCount === 1 ? firstResponse : secondResponse;
    return {
      ok: true,
      json: async () => ({ response: JSON.stringify(payload) }),
    };
  });
};

const OLLAMA_BASE_PREFS = Object.freeze({
  [CONFIG.RULES_PREF]: JSON.stringify([{ name: "Dev", domains: ["github.com"], titleTerms: [] }]),
  [CONFIG.AI_OLLAMA_HOST_PREF]: "http://127.0.0.1:11434",
  [CONFIG.AI_OLLAMA_MODEL_PREF]: "test-model",
  [CONFIG.AI_ENGINE_PREF]: "ollama",
  [CONFIG.AI_EXISTING_BEHAVIOR_PREF]: "transient",
  [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "transient",
  [PROGRESS_STYLE_PREF]: "solid",
  [PROGRESS_COLOR_PREF]: "#33aa77",
});

const SKIP_ONLY_PREFS = Object.freeze({
  [CONFIG.AI_ENGINE_PREF]: "off",
  [CONFIG.SKIP_DOMAINS_PREF]: JSON.stringify(["skip.test"]),
});

const setupClickEnv = (t, extraPrefs = {}) => {
  setProgressTimingsForTests({ pass1RapidFillMs: 0, completionDwellMs: 0 });
  const env = createFakeZenEnv({ workspaces: ["ws-a", "ws-b"], activeWorkspace: "ws-a" });
  const restoreEnv = env.install();
  const { prefs, restore: restoreServices } = installMockServices({
    ...OLLAMA_BASE_PREFS,
    ...extraPrefs,
  });
  const toasts = installToastSpy(t);

  const prevFetch = globalThis.fetch;
  t.after(() => {
    resetActiveRunForTests();
    resetProgressTimingsForTests();
    globalThis.fetch = prevFetch;
    restoreServices();
    restoreEnv();
  });

  return { env, prefs, toasts };
};

const assertIdleWand = (btn, sep, { initialized = true } = {}) => {
  assert.equal(btn.classList.contains("zao-thinking"), false);
  assert.equal(btn.getAttribute("data-zao-progress-style"), null);
  assert.equal(btn.getAttribute("data-zao-progress-state"), null);
  assert.equal(btn.style.getPropertyValue("--zao-progress-pct"), "");
  assert.equal(btn.style.getPropertyValue("--zao-progress-ratio"), "");
  assert.equal(
    btn.getAttribute("tooltiptext"),
    initialized ? "Auto Organize Tabs (domain rules + AI fallback)" : null,
  );
  assert.equal(btn.getAttribute("aria-busy"), null);
  if (sep) {
    assert.equal(sep.getAttribute("data-zao-progress-style"), null);
    assert.equal(sep.getAttribute("data-zao-progress-state"), null);
  }
};

describe("ollama-transport cancellation vs timeout", () => {
  it("distinguishes caller abort from timeout and suppresses reportOllamaError on abort", async (t) => {
    const toasts = installToastSpy(t);
    const prevFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = prevFetch;
    });

    // External abort on checkOllamaReady returns aborted: true and never triggers toast.
    const checkController = new AbortController();
    globalThis.fetch = waitForAbortFetch;

    const checkPromise = checkOllamaReady("http://127.0.0.1:11434", "qwen2.5:1.5b", checkController.signal);
    checkController.abort();
    const checkRes = await checkPromise;
    assert.equal(checkRes.ok, false);
    assert.equal(checkRes.aborted, true);
    assert.equal(checkRes.error, "Cancelled by user");

    // External abort on ollamaGenerateJson returns errorType: "aborted".
    const genController = new AbortController();
    const genPromise = ollamaGenerateJson("http://127.0.0.1:11434", "qwen2.5:1.5b", "prompt", genController.signal);
    genController.abort();
    const genRes = await genPromise;
    assert.equal(genRes.ok, false);
    assert.equal(genRes.aborted, true);
    assert.equal(genRes.errorType, "aborted");
    assert.equal(genRes.error, "Cancelled by user");

    // Timeout (caller signal NOT aborted) returns network timeout, not aborted.
    const liveController = new AbortController();
    globalThis.fetch = async () => {
      throw makeAbortError("internal timeout");
    };
    const timeoutCheck = await checkOllamaReady("http://127.0.0.1:11434", "qwen2.5:1.5b", liveController.signal);
    assert.equal(timeoutCheck.reachable, false);
    assert.equal(Boolean(timeoutCheck.aborted), false);
    assert.match(timeoutCheck.error, /timeout/i);

    const timeoutGen = await ollamaGenerateJson("http://127.0.0.1:11434", "qwen2.5:1.5b", "prompt", liveController.signal);
    assert.equal(timeoutGen.ok, false);
    assert.equal(Boolean(timeoutGen.aborted), false);
    assert.equal(timeoutGen.errorType, "network");
    assert.match(timeoutGen.error, /timeout/i);

    // reportOllamaError must stay completely silent on aborted results.
    reportOllamaError("http://127.0.0.1:11434", "qwen2.5:1.5b", checkRes);
    reportOllamaError("http://127.0.0.1:11434", "qwen2.5:1.5b", genRes);
    assert.deepEqual(toasts, []);

    // Non-aborted unreachable still reports a toast.
    reportOllamaError("http://127.0.0.1:11434", "qwen2.5:1.5b", timeoutCheck);
    assert.equal(toasts.length, 1);
  });

  it("keeps timeout/abort active during res.json() and returns structured errors without throwing", async (t) => {
    const prevFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = prevFetch;
    });

    // Abort while res.json() is pending must return aborted: true without throwing.
    const bodyAbort = new AbortController();
    let seenSignal = null;
    let bodySignalAborted = false;
    globalThis.fetch = async (_url, opts = {}) => {
      seenSignal = opts.signal;
      return {
        ok: true,
        json: () =>
          new Promise((_resolve, reject) => {
            opts.signal?.addEventListener("abort", () => {
              bodySignalAborted = true;
              reject(makeAbortError("body aborted"));
            }, { once: true });
          }),
      };
    };

    const abortedPromise = ollamaGenerateJson("http://127.0.0.1:11434", "qwen2.5:1.5b", "prompt", bodyAbort.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(seenSignal.aborted, false);
    bodyAbort.abort();
    const abortedBodyRes = await abortedPromise;
    assert.equal(bodySignalAborted, true);
    assert.equal(abortedBodyRes.ok, false);
    assert.equal(abortedBodyRes.aborted, true);
    assert.equal(abortedBodyRes.errorType, "aborted");

    // SyntaxError from res.json() returns errorType: "parse" instead of rejecting.
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => {
        throw new SyntaxError("Unexpected token < in JSON");
      },
    });
    const parseErrRes = await ollamaGenerateJson("http://127.0.0.1:11434", "qwen2.5:1.5b", "prompt");
    assert.equal(parseErrRes.ok, false);
    assert.equal(Boolean(parseErrRes.aborted), false);
    assert.equal(parseErrRes.errorType, "parse");

    // Generic body-read rejection returns errorType: "network" instead of rejecting.
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => {
        throw new TypeError("stream reset");
      },
    });
    const streamErrRes = await ollamaGenerateJson("http://127.0.0.1:11434", "qwen2.5:1.5b", "prompt");
    assert.equal(streamErrRes.ok, false);
    assert.equal(Boolean(streamErrRes.aborted), false);
    assert.equal(streamErrRes.errorType, "network");
    assert.match(streamErrRes.error, /stream reset/);
  });

  it("runPass2Ollama and runPass2OllamaFresh return aborted without toasting on mid-fetch abort", async (t) => {
    const { toasts } = setupClickEnv(t);
    const controller = new AbortController();
    const tabs = [
      { url: "https://one.test/", hostname: "one.test", title: "One", _tab: null },
      { url: "https://two.test/", hostname: "two.test", title: "Two", _tab: null },
    ];
    const rules = [{ name: "Dev", domains: ["github.com"] }];

    globalThis.fetch = waitForAbortFetch;

    const p1 = runPass2Ollama(tabs, rules, { signal: controller.signal });
    const p2 = runPass2OllamaFresh(tabs, { signal: controller.signal });
    setTimeout(() => controller.abort(), 10);

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.aborted, true);
    assert.equal(r2.aborted, true);
    assert.deepEqual(r1.newGroups, []);
    assert.deepEqual(r2.newGroups, []);
    assert.deepEqual(toasts, []);
  });
});

describe("single-flight guard, double-click grace, and live progress wiring", () => {
  it("ignores rapid double-click within 400ms grace and keeps the first run alive", async (t) => {
    const { env, toasts } = setupClickEnv(t);
    env.addTab("ws-a", { url: "https://recipe1.test/", title: "Pasta" });

    const genStarted = createDeferred();
    const releaseGen = createDeferred();
    let abortedSeen = false;
    let generateCalls = 0;

    globalThis.fetch = makeOllamaFetch(async (_url, opts) => {
      generateCalls++;
      opts.signal?.addEventListener("abort", () => {
        abortedSeen = true;
      }, { once: true });
      genStarted.resolve();
      await releaseGen.promise;
      return { ok: true, json: async () => ({ response: JSON.stringify({ 0: "Cooking" }) }) };
    });

    const runPromise = handleOrganizeClick({ now: () => 1000 });
    await genStarted.promise;
    const firstRun = getActiveRun();
    assert.ok(firstRun);

    // Click at +399ms: inside grace window, must be ignored.
    await handleOrganizeClick({ now: () => 1399 });
    assert.equal(getActiveRun(), firstRun);
    assert.equal(firstRun.controller.signal.aborted, false);
    assert.equal(abortedSeen, false);
    assert.equal(generateCalls, 1);

    releaseGen.resolve();
    await runPromise;
    assert.equal(getActiveRun(), null);
    assert.ok(findGroupByLabel("Cooking", "ws-a"));
    assert.deepEqual(toasts, []);
  });

  it("cancels after 400ms, clears Workspace A progress even after switching to B, keeps Pass 1, skips Pass 2 and toasts", async (t) => {
    const { env, toasts } = setupClickEnv(t);
    const devTab = env.addTab("ws-a", { url: "https://github.com/org/repo", title: "Repo" });
    env.addTab("ws-a", { url: "https://recipe1.test/", title: "Pasta" });
    env.addTab("ws-a", { url: "https://recipe2.test/", title: "Bread" });
    const btnA = env.getWandButton("ws-a");
    const sepA = btnA.closest(".pinned-tabs-container-separator");
    const btnB = env.getWandButton("ws-b");

    const genStarted = createDeferred();
    let seenSignal = null;
    let invalidateCalls = 0;
    let updateContainersCalls = 0;
    env.gBrowser.tabContainer._invalidateCachedTabs = () => {
      invalidateCalls++;
    };
    env.gZenWorkspaces.updateTabsContainers = () => {
      updateContainersCalls++;
    };

    globalThis.fetch = makeOllamaFetch((url, opts) => {
      seenSignal = opts.signal;
      genStarted.resolve();
      return waitForAbortFetch(url, opts);
    });

    const runPromise = handleOrganizeClick({ now: () => 1000 });
    await genStarted.promise;

    // Progress state is active on Workspace A only with determinate monotonic fill.
    assert.equal(btnA.getAttribute("data-zao-progress-style"), "solid");
    assert.equal(btnA.getAttribute("data-zao-progress-state"), "determinate");
    assert.equal(sepA.getAttribute("data-zao-progress-style"), "solid");
    assert.ok(Number(btnA.style.getPropertyValue("--zao-progress-ratio")) > 0.33);
    assert.match(btnA.getAttribute("tooltiptext"), /Ollama.*click to cancel/i);
    assertIdleWand(btnB, null, { initialized: false });

    // Switch to Workspace B mid-run and click Stop at exact 400ms boundary.
    env.gZenWorkspaces.switchWorkspace("ws-b");
    await handleOrganizeClick({ now: () => 1400 });

    assert.equal(seenSignal.aborted, true);
    assert.ok(getActiveRun());
    assert.equal(getActiveRun().cancelling, true);
    assertIdleWand(btnA, sepA);
    assertIdleWand(btnB, null, { initialized: false });
    assert.deepEqual(toasts, ["Cancelled organize in another workspace"]);

    // Clicking again while still cancelling shows feedback without duplicating
    // the cross-workspace cancel toast or starting a concurrent run.
    await handleOrganizeClick({ now: () => 1500 });
    assert.deepEqual(toasts, [
      "Cancelled organize in another workspace",
      "Still cancelling...",
    ]);

    await runPromise;
    assert.equal(getActiveRun(), null);

    // Abort after Pass 1 DOM moves must settle tab indices to prevent sticky drags.
    assert.ok(invalidateCalls >= 1);
    assert.ok(updateContainersCalls >= 1);

    // Pass 1 move stayed intact; Pass 2 group was never created.
    const devGroup = findGroupByLabel("Dev", "ws-a");
    assert.ok(devGroup);
    assert.equal(devGroup.contains(devTab), true);
    assert.equal(findGroupByLabel("Cooking", "ws-a"), null);
    assert.equal(findGroupByLabel("Cooking", "ws-b"), null);
  });

  it("keeps activeRun set with cancelling: true until unwind finishes, blocking concurrent runs", async (t) => {
    const { env, toasts } = setupClickEnv(t);
    env.addTab("ws-a", { url: "https://one.test/", title: "One" });
    const btnA = env.getWandButton("ws-a");

    const run1Started = createDeferred();
    const run1Unwind = createDeferred();
    const run2Started = createDeferred();
    const run2Release = createDeferred();
    let genCount = 0;

    globalThis.fetch = makeOllamaFetch(async () => {
      genCount++;
      if (genCount === 1) {
        run1Started.resolve();
        await run1Unwind.promise;
        return { ok: true, json: async () => ({ response: JSON.stringify({ 0: "OldGroup" }) }) };
      }
      run2Started.resolve();
      await run2Release.promise;
      return { ok: true, json: async () => ({ response: JSON.stringify({ 0: "NewGroup" }) }) };
    });

    const run1Promise = handleOrganizeClick({ now: () => 1000 });
    await run1Started.promise;
    const run1Ref = getActiveRun();
    assert.ok(run1Ref);
    assert.equal(run1Ref.cancelling, false);

    // Cancel Run 1 at +500ms while its async step ignores abort and stays pending.
    await handleOrganizeClick({ now: () => 1500 });
    assert.equal(getActiveRun(), run1Ref);
    assert.equal(run1Ref.cancelling, true);
    assert.equal(run1Ref.controller.signal.aborted, true);
    assertIdleWand(btnA);
    // Same-workspace cancel stays silent (no error or cross-workspace toast).
    assert.deepEqual(toasts, []);

    // A second click while Run 1 is unwinding shows feedback without starting a concurrent run.
    await handleOrganizeClick({ now: () => 1600 });
    assert.equal(getActiveRun(), run1Ref);
    assert.equal(genCount, 1);
    assert.deepEqual(toasts, ["Still cancelling..."]);

    // Once Run 1 unwinds, activeRun clears and a new run succeeds cleanly.
    run1Unwind.resolve();
    await run1Promise;
    assert.equal(getActiveRun(), null);
    assert.equal(findGroupByLabel("OldGroup", "ws-a"), null);

    const run2Promise = handleOrganizeClick({ now: () => 1700 });
    await run2Started.promise;
    assert.equal(genCount, 2);
    run2Release.resolve();
    await run2Promise;
    assert.equal(getActiveRun(), null);
    assertIdleWand(btnA);
    assert.ok(findGroupByLabel("NewGroup", "ws-a"));
    assert.deepEqual(toasts, ["Still cancelling..."]);
  });

  it("settles tab list on non-aborted early return after pre-Pass-2 DOM mutations", async (t) => {
    const { env } = setupClickEnv(t, SKIP_ONLY_PREFS);
    env.addTab("ws-a", { url: "https://skip.test/a", title: "Skip Me" });

    let invalidateCalls = 0;
    let updateContainersCalls = 0;
    env.gBrowser.tabContainer._invalidateCachedTabs = () => {
      invalidateCalls++;
    };
    env.gZenWorkspaces.updateTabsContainers = () => {
      updateContainersCalls++;
    };

    await handleOrganizeClick({ now: () => 1000 });
    assert.equal(getActiveRun(), null);
    assert.ok(invalidateCalls >= 1);
    assert.ok(updateContainersCalls >= 1);
  });

  it("clears activeRun and resets wand even when settleTabList or finally cleanup throws", async (t) => {
    const { env } = setupClickEnv(t, SKIP_ONLY_PREFS);
    env.addTab("ws-a", { url: "https://skip.test/a", title: "Skip A" });
    env.addTab("ws-b", { url: "https://skip.test/b", title: "Skip B" });
    const btnA = env.getWandButton("ws-a");
    const sepA = btnA.closest(".pinned-tabs-container-separator");
    const origInvalidate = env.gBrowser.tabContainer._invalidateCachedTabs;
    const origUpdateContainers = env.gZenWorkspaces.updateTabsContainers;
    const origWarn = console.warn;
    t.after(() => {
      console.warn = origWarn;
    });

    // 1. Underlying settle hooks throw: settleTabList catches and activeRun clears.
    env.gBrowser.tabContainer._invalidateCachedTabs = () => {
      throw new Error("invalidate boom");
    };
    await handleOrganizeClick({ now: () => 1000 });
    assert.equal(getActiveRun(), null);
    assertIdleWand(btnA, sepA);

    env.gBrowser.tabContainer._invalidateCachedTabs = origInvalidate;
    env.gZenWorkspaces.updateTabsContainers = () => {
      throw new Error("containers boom");
    };
    await handleOrganizeClick({ now: () => 1500 });
    assert.equal(getActiveRun(), null);
    assertIdleWand(btnA, sepA);

    // 2. An unexpected error escapes finally cleanup: nested try/finally still clears activeRun and resets wand.
    env.gZenWorkspaces.switchWorkspace("ws-b");
    const btnB = env.getWandButton("ws-b");
    const sepB = btnB.closest(".pinned-tabs-container-separator");
    console.warn = (...args) => {
      if (String(args[0]).includes("early-return tab-list settle")) {
        throw new Error("cleanup exploded");
      }
      return origWarn(...args);
    };

    await assert.rejects(() => handleOrganizeClick({ now: () => 2000 }), /cleanup exploded/);
    assert.equal(getActiveRun(), null);
    assertIdleWand(btnB, sepB);

    // 3. Subsequent organize run recovers cleanly once the broken hooks are restored.
    console.warn = origWarn;
    env.gZenWorkspaces.updateTabsContainers = origUpdateContainers;
    const devTab = env.addTab("ws-b", { url: "https://github.com/org/repo", title: "Repo" });

    await handleOrganizeClick({ now: () => 3000 });
    assert.equal(getActiveRun(), null);
    assertIdleWand(btnB, sepB);
    const devGroup = findGroupByLabel("Dev", "ws-b");
    assert.ok(devGroup);
    assert.equal(devGroup.contains(devTab), true);
  });

  it("keeps Ollama collision-dedupe progress indeterminate without misleading 100% tab ratios", async (t) => {
    const { env } = setupClickEnv(t, {
      [CONFIG.LOCAL_ACKNOWLEDGED_PREF]: true,
    });
    installFakeLocalEngines(t, {
      onEmbed: () => [[[1, 0, 0, 0]]],
      onTopic: () => [{ generated_text: "Topic" }],
    });

    const tabs = [
      { url: "https://a.test/", hostname: "a.test", title: "Alpha", _tab: null },
      { url: "https://b.test/", hostname: "b.test", title: "Beta", _tab: null },
    ];
    const rules = [{ name: "Dev", domains: ["github.com"] }];

    globalThis.fetch = makeTwoStepOllamaFetch(
      { 0: "Content Unavailable", 1: "Content Unavailability" },
      {
        "Content Unavailable": "Content Unavailable",
        "Content Unavailability": "Content Unavailability",
      },
    );

    const events = [];
    await runPass2Ollama(tabs, rules, {
      onProgress: (ev) => events.push(ev),
    });

    assert.ok(events.some((ev) => ev.phase === PROGRESS_PHASE.OLLAMA && ev.indeterminate === true && ev.message === "Checking duplicate group names..."));
    assert.equal(events.some((ev) => ev.phase === PROGRESS_PHASE.EMBEDDING), false);
    assert.ok(
      events
        .filter((ev) => ev.phase !== PROGRESS_PHASE.METADATA)
        .every((ev) => ev.indeterminate === true),
    );
    assert.ok(env.getWandButton("ws-a"));
  });

  it("preserves Ollama sub-phase progress messages with cancel hint", async (t) => {
    const { env } = setupClickEnv(t);
    env.addTab("ws-a", { url: "https://one.test/", title: "One" });
    env.addTab("ws-a", { url: "https://two.test/", title: "Two" });
    const btnA = env.getWandButton("ws-a");

    const tooltips = [];
    observeWandTooltips(btnA, "determinate", (tip) => tooltips.push(tip));

    globalThis.fetch = makeTwoStepOllamaFetch(
      { 0: "Cooking", 1: "Recipes" },
      { Cooking: "Food", Recipes: "Food" },
    );

    await handleOrganizeClick({ now: () => 2000 });
    assert.ok(tooltips.some((tip) => tip === "Merging similar categories with Ollama... - click to cancel"));
    assertIdleWand(btnA);
  });
});

const installFakeLocalEngines = (t, { onEmbed, onTopic }) => {
  const prevChromeUtils = globalThis.ChromeUtils;
  resetEnginesForTests();
  globalThis.ChromeUtils = {
    importESModule: (uri) => {
      if (!String(uri).includes("EngineProcess")) return {};
      return {
        createEngine: async ({ taskName }) => ({
          run: async () => (taskName === "feature-extraction" ? onEmbed() : onTopic()),
        }),
      };
    },
  };
  t.after(() => {
    resetEnginesForTests();
    if (prevChromeUtils === undefined) delete globalThis.ChromeUtils;
    else globalThis.ChromeUtils = prevChromeUtils;
  });
};

const observeWandTooltips = (btn, state, onCapture) => {
  const origSetAttr = btn.setAttribute.bind(btn);
  btn.setAttribute = (name, val) => {
    origSetAttr(name, val);
    // tooltiptext is written last by applyProgressState, so all style vars are settled.
    if (name === "tooltiptext" && btn.getAttribute("data-zao-progress-state") === state) {
      onCapture(val);
    }
  };
};

describe("local AI cancellation and determinate progress", () => {
  it("aborts embedBatch, runPass2, and runPass2Fresh cleanly between chunks without toasting", async (t) => {
    const { env, toasts } = setupClickEnv(t, { [CONFIG.AI_ENGINE_PREF]: "local" });
    let embedCalls = 0;
    let topicCalls = 0;
    const fakeVec = [1, 0, 0, 0];
    installFakeLocalEngines(t, {
      onEmbed: () => {
        embedCalls++;
        return [[fakeVec]];
      },
      onTopic: () => {
        topicCalls++;
        return [{ generated_text: "Topic Name" }];
      },
    });

    const inputs = [
      { title: "One", hostname: "one.test" },
      { title: "Two", hostname: "two.test" },
      { title: "Three", hostname: "three.test" },
      { title: "Four", hostname: "four.test" },
    ];

    // Abort after chunk 1 completes (batchSize=2).
    const controller = new AbortController();
    const events = [];
    const partial = await embedBatch(inputs, {
      batchSize: 2,
      signal: controller.signal,
      onProgress: (ev) => {
        events.push(ev);
        if (ev.phase === PROGRESS_PHASE.EMBEDDING && ev.completed === 2) {
          controller.abort();
        }
      },
    });
    assert.equal(partial.length, 2);
    assert.equal(embedCalls, 2);
    assert.equal(events[0].phase, PROGRESS_PHASE.MODEL_LOAD);
    assert.equal(events[0].indeterminate, true);
    assert.deepEqual(events[1], { phase: PROGRESS_PHASE.EMBEDDING, indeterminate: false, completed: 2, total: 4 });

    // Full runPass2 emits determinate embedding and naming progress events.
    const t1 = env.addTab("ws-a", { url: "https://a.test/", title: "Alpha" });
    const t2 = env.addTab("ws-a", { url: "https://b.test/", title: "Beta" });
    const unmatched = [
      { _tab: t1, url: "https://a.test/", hostname: "a.test", title: "Alpha" },
      { _tab: t2, url: "https://b.test/", title: "Beta", hostname: "b.test" },
    ];
    const pass2Events = [];
    const pass2Result = await runPass2(unmatched, [], "ws-a", {
      onProgress: (ev) => pass2Events.push(ev),
    });
    assert.equal(pass2Result.newGroups.length, 1);
    assert.equal(topicCalls, 1);
    assert.ok(pass2Events.some((e) => e.phase === PROGRESS_PHASE.EMBEDDING && e.indeterminate === false && e.completed === 2 && e.total === 2));
    assert.ok(pass2Events.some((e) => e.phase === PROGRESS_PHASE.NAMING && e.indeterminate === false && e.completed === 1 && e.total === 1));

    // Abort mid-runPass2 during naming returns aborted: true and skips toasting.
    const nameAbort = new AbortController();
    const abortedPass2 = await runPass2(unmatched, [], "ws-a", {
      signal: nameAbort.signal,
      onProgress: (ev) => {
        if (ev.phase === PROGRESS_PHASE.EMBEDDING) nameAbort.abort();
      },
    });
    assert.equal(abortedPass2.aborted, true);
    assert.deepEqual(abortedPass2.newGroups, []);

    // Abort mid-runPass2Fresh during metadata/embedding returns aborted: true and skips toasting.
    const freshAbort = new AbortController();
    const abortedFresh = await runPass2Fresh(unmatched, {
      signal: freshAbort.signal,
      onProgress: (ev) => {
        if (ev.phase === PROGRESS_PHASE.METADATA) freshAbort.abort();
      },
    });
    assert.equal(abortedFresh.aborted, true);
    assert.deepEqual(abortedFresh.newGroups, []);

    // Wire live determinate progress through handleOrganizeClick on Local AI.
    const btnA = env.getWandButton("ws-a");
    const sepA = btnA.closest(".pinned-tabs-container-separator");
    const observedRatios = [];
    observeWandTooltips(btnA, "determinate", (tooltip) => {
      observedRatios.push({
        pct: btnA.style.getPropertyValue("--zao-progress-pct"),
        ratio: btnA.style.getPropertyValue("--zao-progress-ratio"),
        tooltip,
      });
    });
    await handleOrganizeClick({ now: () => 5000 });
    assert.ok(observedRatios.length >= 2);
    assert.equal(observedRatios[0].pct, "0%");
    assert.match(observedRatios[0].tooltip, /click to cancel/i);
    assert.equal(observedRatios[observedRatios.length - 1].pct, "100%");
    assert.equal(observedRatios[observedRatios.length - 1].ratio, "1");
    for (let i = 1; i < observedRatios.length; i++) {
      assert.ok(Number(observedRatios[i].ratio) >= Number(observedRatios[i - 1].ratio));
    }
    assertIdleWand(btnA, sepA);
    assert.deepEqual(toasts, []);
  });

  it("emits monotonically non-decreasing embedding progress across unmatched and existing group tabs", async (t) => {
    const { env, toasts } = setupClickEnv(t, { [CONFIG.AI_ENGINE_PREF]: "local" });
    installFakeLocalEngines(t, {
      onEmbed: () => [[[0.5, 0.5, 0, 0]]],
      onTopic: () => [{ generated_text: "Topic" }],
    });

    const dev1 = env.addTab("ws-a", { url: "https://github.com/a", title: "GH A" });
    const dev2 = env.addTab("ws-a", { url: "https://github.com/b", title: "GH B" });
    env.addGroup("ws-a", { label: "Dev", tabs: [dev1, dev2] });

    const u1 = env.addTab("ws-a", { url: "https://alpha.test/", title: "Alpha" });
    const u2 = env.addTab("ws-a", { url: "https://beta.test/", title: "Beta" });
    const rules = [{ name: "Dev", domains: ["github.com"], titleTerms: [] }];
    const unmatched = [
      { _tab: u1, url: "https://alpha.test/", hostname: "alpha.test", title: "Alpha" },
      { _tab: u2, url: "https://beta.test/", hostname: "beta.test", title: "Beta" },
    ];

    const embeddingEvents = [];
    await runPass2(unmatched, rules, "ws-a", {
      onProgress: (ev) => {
        if (ev.phase === PROGRESS_PHASE.EMBEDDING) embeddingEvents.push(ev);
      },
    });

    assert.equal(embeddingEvents.length, 2);
    assert.deepEqual(embeddingEvents[0], {
      phase: PROGRESS_PHASE.EMBEDDING,
      indeterminate: false,
      completed: 2,
      total: 4,
      stage: "unmatched",
      tabsCompleted: 2,
      tabsTotal: 2,
    });
    assert.deepEqual(embeddingEvents[1], {
      phase: PROGRESS_PHASE.EMBEDDING,
      indeterminate: false,
      completed: 4,
      total: 4,
      stage: "existing-groups",
      tabsCompleted: 2,
      tabsTotal: 2,
    });

    // Verify ratios never decrease across the full handleOrganizeClick run and
    // existing-group reference embeddings never inflate the displayed tab count.
    const btnA = env.getWandButton("ws-a");
    const observed = [];
    observeWandTooltips(btnA, "determinate", (tooltip) => {
      observed.push({
        ratio: Number(btnA.style.getPropertyValue("--zao-progress-ratio")),
        tooltip,
      });
    });

    await handleOrganizeClick({ now: () => 6000 });
    assert.ok(observed.length >= 3);
    for (let i = 1; i < observed.length; i++) {
      assert.ok(observed[i].ratio >= observed[i - 1].ratio);
    }
    assert.ok(observed.some((entry) => entry.tooltip === "Sorting 2 / 4 tabs - click to cancel"));
    assert.ok(observed.some((entry) => entry.tooltip === "Sorting 4 / 4 tabs - click to cancel"));
    assert.equal(observed.some((entry) => /\b6 tabs\b/.test(entry.tooltip)), false);
    assert.equal(observed.some((entry) => /\(\d+%\)/.test(entry.tooltip)), false);
    assert.equal(observed[observed.length - 1].ratio, 1);
    assert.equal(observed[observed.length - 1].tooltip, "Sorted 4 / 4 tabs");
    assertIdleWand(btnA);
    assert.deepEqual(toasts, []);
  });
});

describe("showPreviewModal AbortSignal", () => {
  it("resolves null immediately if already aborted and closes cleanly on mid-open abort", async (t) => {
    const env = createFakeZenEnv({ workspaces: ["ws-a"], activeWorkspace: "ws-a" });
    const restoreEnv = env.install();
    t.after(restoreEnv);

    // Stub dialog showModal/close on FakeElement instances created by h().
    const origCreate = env.document.createElementNS.bind(env.document);
    let closedCount = 0;
    env.document.createElementNS = (ns, tag) => {
      const el = origCreate(ns, tag);
      if (tag === "dialog") {
        el.showModal = () => { el.open = true; };
        el.close = () => {
          el.open = false;
          closedCount++;
        };
      }
      el.focus = () => {};
      return el;
    };

    const plan = { assignedToExisting: [], newGroups: [{ name: "Test", tabs: [] }], skipped: [] };

    // Pre-aborted signal resolves null without opening a dialog.
    const preAborted = new AbortController();
    preAborted.abort();
    const res1 = await showPreviewModal({ plan, signal: preAborted.signal });
    assert.equal(res1, null);
    assert.equal(env.document.querySelector(".zao-preview-dialog"), null);

    // Mid-open abort closes and removes the dialog and resolves null.
    const midController = new AbortController();
    const modalPromise = showPreviewModal({ plan, signal: midController.signal });
    assert.ok(env.document.querySelector(".zao-preview-dialog"));
    midController.abort();
    const res2 = await modalPromise;
    assert.equal(res2, null);
    assert.equal(closedCount, 1);
    assert.equal(env.document.querySelector(".zao-preview-dialog"), null);
  });
});
