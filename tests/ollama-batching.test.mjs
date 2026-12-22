import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { CONFIG } from "../modules/config.mjs";
import { DEFAULT_AI_EXISTING_BEHAVIOR, DEFAULT_AI_NEW_GROUP_BEHAVIOR } from "../modules/ai-engine-fields.mjs";
import { findGroupByLabel } from "../modules/groups.mjs";
import { getOllamaBatchSize } from "../modules/rules.mjs";
import { PROGRESS_STAGE } from "../modules/progress-tracker.mjs";
import {
  classifyExistingGroupsBatch,
  runPass2Ollama,
  runPass2OllamaFresh,
  unifiedClassifyOllama,
} from "../modules/ollama.mjs";
import { handleOrganizeClick, resetActiveRunForTests } from "../modules/click-handler.mjs";
import { createDeferred, createFakeZenEnv, stubModalDialogs } from "./helpers/fake-gbrowser.mjs";
import { installMockServices } from "./helpers/mock-prefs.mjs";

const HOST = "http://127.0.0.1:11434";
const MODEL = "test-model";
const BASE_PREFS = {
  [CONFIG.AI_OLLAMA_HOST_PREF]: HOST,
  [CONFIG.AI_OLLAMA_MODEL_PREF]: MODEL,
};

// ─── Mock Ollama ─────────────────────────────────────────────────────────────

const TAB_LINE = /^(\d+)\. (\S+) - "(.*)"$/gm;
const hostId = (host) => Number(/^t(\d+)\./.exec(host)?.[1]);
const ndjson = (obj) => {
  const bytes = new TextEncoder().encode(`${JSON.stringify({ response: JSON.stringify(obj), done: true })}\n`);
  // Streaming readers use `body`; the non-streaming path (no onProgress) uses `json()`.
  return {
    ok: true,
    json: async () => ({ response: JSON.stringify(obj) }),
    body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
  };
};
const httpError = () => ({ ok: false, status: 500, text: async () => "boom" });
const abortError = () => Object.assign(new Error("Aborted"), { name: "AbortError" });
const waitForAbort = (opts) => new Promise((_res, rej) => {
  opts.signal?.addEventListener("abort", () => rej(abortError()), { once: true });
});

const topicOf = (id) => `Topic ${id % 5}`;
const defaultAnswer = (req) => Object.fromEntries(req.tabs.map((t) => [t.n, topicOf(hostId(t.host))]));

/**
 * Install a fetch mock that records every generate request (prompt tab ids,
 * merge-vs-classify, concurrency) and answers with `answer(req)`; `onRequest`
 * may return a custom response for request number `n` (1-based).
 */
const installMock = ({ answer = defaultAnswer, onRequest } = {}) => {
  const state = { requests: [], inFlight: 0, maxInFlight: 0 };
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).includes("/api/tags")) {
      return { ok: true, json: async () => ({ models: [{ name: MODEL }] }) };
    }
    const prompt = JSON.parse(opts.body).prompt;
    const tabs = [...prompt.matchAll(TAB_LINE)].map((m) => ({ n: Number(m[1]), host: m[2] }));
    const req = { prompt, tabs, merge: !prompt.includes("\nTabs:\n") };
    state.requests.push(req);
    state.inFlight++;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    try {
      await new Promise((r) => setImmediate(r));
      const custom = await onRequest?.(state.requests.length, opts, req);
      return custom || ndjson(req.merge ? {} : answer(req));
    } finally {
      state.inFlight--;
    }
  };
  state.classify = () => state.requests.filter((r) => !r.merge);
  state.merges = () => state.requests.filter((r) => r.merge);
  return state;
};

const setup = (t, prefs = {}) => {
  const prevFetch = globalThis.fetch;
  const prevWarn = console.warn;
  const toasts = [];
  console.warn = (...args) => {
    const line = args.join(" ");
    if (line.includes("toast (no gZenUIManager):")) toasts.push(line);
  };
  const { restore } = installMockServices({ ...BASE_PREFS, ...prefs });
  t.after(() => {
    globalThis.fetch = prevFetch;
    console.warn = prevWarn;
    restore();
  });
  return toasts;
};

const makeTabs = (n, { idOf = (i) => i } = {}) =>
  Array.from({ length: n }, (_, i) => {
    const id = idOf(i);
    return { id, seq: i, hostname: `t${id}.test`, title: `Page ${id}`, url: `https://t${id}.test/` };
  });

// Flatten a Pass 2 plan into tabInfo -> placement, asserting no tab appears twice.
const placementsOf = (plan) => {
  const out = new Map();
  const put = (tab, where) => {
    assert.equal(out.has(tab), false, `tab ${tab.seq} placed twice`);
    out.set(tab, where);
  };
  for (const a of plan.assignedToExisting) put(a.tabInfo, a.groupName);
  for (const g of plan.newGroups) for (const tab of g.tabs) put(tab, g.name);
  for (const tab of plan.skipped) put(tab, "skipped");
  return out;
};

// ─── Pref reader ─────────────────────────────────────────────────────────────

describe("getOllamaBatchSize", () => {
  it("defaults to 50 and accepts any positive safe integer", (t) => {
    const { prefs, restore } = installMockServices({});
    t.after(restore);
    assert.equal(getOllamaBatchSize(), 50);
    for (const [raw, want] of [["1", 1], ["30", 30], ["50", 50], [" 75 ", 75], ["100000", 100000], ["9007199254740991", 9007199254740991]]) {
      prefs.setStringPref(CONFIG.AI_OLLAMA_BATCH_SIZE_PREF, raw);
      assert.equal(getOllamaBatchSize(), want, raw);
    }
  });

  it("falls back to 50 for zero, negative, fractional, unsafe and non-numeric values", (t) => {
    const { prefs, restore } = installMockServices({});
    t.after(restore);
    for (const raw of ["0", "-3", "1.5", "abc", "", "  ", "9007199254740993", "Infinity", "12px"]) {
      prefs.setStringPref(CONFIG.AI_OLLAMA_BATCH_SIZE_PREF, raw);
      assert.equal(getOllamaBatchSize(), 50, JSON.stringify(raw));
    }
  });
});

// ─── Batch boundaries ────────────────────────────────────────────────────────

describe("sequential batch sizes", () => {
  const RULES = [{ name: "A", domains: ["a.test"] }];
  const cases = [
    ["limit 1", "1", 5, [1, 1, 1, 1, 1]],
    ["limit 30", "30", 121, [30, 30, 30, 30, 1]],
    ["limit 50", "50", 121, [50, 50, 21]],
    ["limit above 50", "75", 121, [75, 46]],
    ["limit above input", "500", 121, [121]],
    ["unset", undefined, 121, [50, 50, 21]],
    ["invalid", "abc", 121, [50, 50, 21]],
    ["exactly one full batch", "50", 50, [50]],
    ["one full batch plus one", "50", 51, [50, 1]],
  ];
  for (const [label, pref, n, sizes] of cases) {
    it(`${label}: ${n} tabs -> ${sizes.length} request(s)`, async (t) => {
      setup(t, pref === undefined ? {} : { [CONFIG.AI_OLLAMA_BATCH_SIZE_PREF]: pref });
      const mock = installMock({ answer: (req) => Object.fromEntries(req.tabs.map((x) => [x.n, "A"])) });
      const tabs = makeTabs(n);
      const map = await classifyExistingGroupsBatch(tabs, RULES, HOST, MODEL);
      assert.deepEqual(mock.requests.map((r) => r.tabs.length), sizes);
      assert.equal(mock.maxInFlight, 1);
      assert.equal(map.size, n);
      for (let i = 0; i < n; i++) assert.equal(map.get(i), "A");
    });
  }
});

// ─── 500-tab single sort ─────────────────────────────────────────────────────

describe("500-tab sort with the default batch size", () => {
  const assertTenBatches = (mock) => {
    const classify = mock.classify();
    assert.equal(classify.length, 10);
    assert.deepEqual(classify.map((r) => r.tabs.length), new Array(10).fill(50));
    const ids = classify.flatMap((r) => r.tabs.map((x) => hostId(x.host)));
    assert.equal(new Set(ids).size, 500, "every batch carries distinct tabs");
    assert.equal(mock.maxInFlight, 1);
  };

  it("fresh: 10 sequential requests, one coalesced plan, original order inside each group", async (t) => {
    setup(t);
    const mock = installMock();
    const tabs = makeTabs(500);
    const plan = await runPass2OllamaFresh(tabs, {});
    assertTenBatches(mock);
    assert.equal(mock.merges().length, 0);
    assert.equal(plan.newGroups.length, 5);
    assert.equal(placementsOf(plan).size, 500);
    for (const g of plan.newGroups) {
      const k = Number(g.name.slice(-1));
      assert.deepEqual(g.tabs.map((x) => x.id), tabs.filter((x) => x.id % 5 === k).map((x) => x.id));
    }
    assert.deepEqual(plan.newGroups.map((g) => g.name), ["Topic 0", "Topic 1", "Topic 2", "Topic 3", "Topic 4"]);
  });

  it("unified: existing, new and skipped tabs map back to original positions; merges stay per batch", async (t) => {
    setup(t, { [CONFIG.RULES_PREF]: JSON.stringify([{ name: "Dev", domains: ["github.com"] }]) });
    const expected = (id) => (id % 7 === 0 ? "Dev" : id % 11 === 0 ? "skipped" : topicOf(id));
    const mock = installMock({
      answer: (req) => Object.fromEntries(req.tabs.map((x) => [x.n, expected(hostId(x.host))])),
    });
    const tabs = makeTabs(500);
    const plan = await runPass2Ollama(tabs, [{ name: "Dev", domains: ["github.com"] }], {});
    assertTenBatches(mock);
    assert.equal(mock.merges().length, 10, "one bounded merge request per batch");
    for (const m of mock.merges()) {
      assert.ok((m.prompt.match(/^- "/gm) || []).length <= 5, "merge prompt only lists that batch's groups");
    }
    const placed = placementsOf(plan);
    assert.equal(placed.size, 500);
    for (const [tab, where] of placed) assert.equal(where, expected(tab.id), `tab ${tab.id}`);
    assert.equal(plan.newGroups.length, 5);
    assert.deepEqual(plan.assignedToExisting.map((a) => a.tabInfo.id), tabs.filter((x) => x.id % 7 === 0).map((x) => x.id));
  });

  it("unified without existing targets uses the fresh worker once (no double batching)", async (t) => {
    setup(t);
    const mock = installMock();
    const plan = await unifiedClassifyOllama(makeTabs(500), [], HOST, MODEL);
    assertTenBatches(mock);
    assert.equal(placementsOf(plan).size, 500);
  });

  it("classifyExistingGroupsBatch keeps original indices across batches", async (t) => {
    setup(t);
    const names = ["A", "B", "C"];
    const mock = installMock({
      answer: (req) => Object.fromEntries(req.tabs.map((x) => [x.n, names[hostId(x.host) % 3]])),
    });
    const map = await classifyExistingGroupsBatch(makeTabs(500), names.map((name) => ({ name, domains: [] })), HOST, MODEL);
    assertTenBatches(mock);
    assert.equal(map.size, 500);
    for (let i = 0; i < 500; i++) assert.equal(map.get(i), names[i % 3], `index ${i}`);
  });

  it("duplicate inputs: copies inside a batch share one prompt line and every original tab is still placed", async (t) => {
    setup(t);
    const mock = installMock();
    const tabs = makeTabs(100, { idOf: (i) => i % 25 });
    const plan = await runPass2OllamaFresh(tabs, {});
    assert.deepEqual(mock.classify().map((r) => r.tabs.length), [25, 25]);
    const placed = placementsOf(plan);
    assert.equal(placed.size, 100);
    for (const [tab, where] of placed) assert.equal(where, topicOf(tab.id));
  });

  it("coalesces same-named groups case-insensitively and keeps different names separate", async (t) => {
    setup(t, { [CONFIG.AI_OLLAMA_BATCH_SIZE_PREF]: "2" });
    const names = ["Gaming", "News", "gaming ", "Art"];
    installMock({
      answer: (req) => Object.fromEntries(req.tabs.map((x) => [x.n, names[hostId(x.host)]])),
    });
    const plan = await runPass2OllamaFresh(makeTabs(4), {});
    assert.deepEqual(plan.newGroups.map((g) => [g.name, g.tabs.map((x) => x.id)]), [
      ["Gaming", [0, 2]],
      ["News", [1]],
      ["Art", [3]],
    ]);
  });
});

// ─── Progress ────────────────────────────────────────────────────────────────

describe("batched progress", () => {
  it("counts against the whole input, stays monotonic across boundaries and defers merge progress to the last batch", async (t) => {
    setup(t);
    const state = installMock({
      // A one-tab straggler group in every batch forces a merge request per batch.
      answer: (req) => Object.fromEntries(req.tabs.map((x, i) => [x.n, i === 0 ? `Solo ${hostId(x.host)}` : `Topic ${hostId(x.host) % 3}`])),
    });
    const events = [];
    const onProgress = (ev) => events.push({ ev, classifyCount: state.classify().length });
    const plan = await runPass2OllamaFresh(makeTabs(120), { onProgress });

    assert.equal(state.merges().length, 3);
    assert.equal(placementsOf(plan).size, 120);
    const determinate = events.filter(({ ev }) => ev.stage === PROGRESS_STAGE.CLASSIFY && ev.indeterminate === false);
    assert.ok(determinate.length > 0);
    const completed = determinate.map(({ ev }) => ev.completed);
    assert.deepEqual(completed, [...completed].sort((a, b) => a - b));
    assert.ok(determinate.every(({ ev }) => ev.total === 120));
    // Each mock batch streams in one chunk: 50, then 50 more, then the final 20.
    assert.deepEqual(completed, [50, 100, 120]);
    const mergeEvents = events.filter(({ ev }) => ev.stage === PROGRESS_STAGE.MERGE);
    assert.ok(mergeEvents.length > 0);
    assert.ok(mergeEvents.every(({ classifyCount }) => classifyCount === 3), "merge progress only from the last batch");
    assert.ok(events.some(({ ev }) => /batch 2 of 3/.test(ev.message || "")));
  });
});

// ─── Cancel and failure ──────────────────────────────────────────────────────

describe("cancel and failure discard partial Ollama results", () => {
  const EMPTY = { assignedToExisting: [], newGroups: [], skipped: [] };

  it("cancelling during the second request stops scheduling and returns an empty aborted plan", async (t) => {
    const toasts = setup(t);
    const controller = new AbortController();
    const mock = installMock({
      onRequest: (n, opts) => {
        if (n !== 2) return null;
        setTimeout(() => controller.abort(), 5);
        return waitForAbort(opts);
      },
    });
    const plan = await runPass2OllamaFresh(makeTabs(500), { signal: controller.signal });
    assert.equal(plan.aborted, true);
    assert.deepEqual({ ...plan, aborted: undefined }, { ...EMPTY, aborted: undefined });
    assert.equal(mock.requests.length, 2);
    assert.deepEqual(toasts, []);
  });

  it("cancelling between batches schedules no further request", async (t) => {
    const toasts = setup(t);
    const controller = new AbortController();
    const mock = installMock({
      onRequest: (n) => {
        if (n === 1) queueMicrotask(() => controller.abort());
        return null;
      },
    });
    const plan = await runPass2Ollama(makeTabs(500), [{ name: "Dev", domains: ["github.com"] }], { signal: controller.signal });
    assert.equal(plan.aborted, true);
    assert.equal(plan.newGroups.length + plan.assignedToExisting.length, 0);
    assert.equal(mock.requests.length, 1);
    assert.deepEqual(toasts, []);
  });

  it("a later-batch HTTP error fails the whole fresh run: no partial groups, all tabs skipped, error toast, no more requests", async (t) => {
    const toasts = setup(t);
    const mock = installMock({ onRequest: (n) => (n === 7 ? httpError() : null) });
    const tabs = makeTabs(500);
    const plan = await runPass2OllamaFresh(tabs, {});
    assert.equal(mock.requests.length, 7);
    assert.equal(mock.maxInFlight, 1);
    assert.deepEqual(plan.newGroups, []);
    assert.deepEqual(plan.assignedToExisting, []);
    assert.equal(plan.skipped.length, 500);
    assert.ok(plan.failed);
    assert.ok(toasts.some((x) => x.includes("Ollama could not finish")));
  });

  it("a malformed later unified batch fails the run; classifyExistingGroupsBatch rejects with no partial map", async (t) => {
    const toasts = setup(t);
    installMock({ onRequest: (n) => (n === 3 ? ndjson([]) : null) });
    const rules = [{ name: "Dev", domains: ["github.com"] }];
    const plan = await runPass2Ollama(makeTabs(500), rules, {});
    assert.ok(plan.failed);
    assert.deepEqual(plan.newGroups, []);
    assert.deepEqual(plan.assignedToExisting, []);
    assert.ok(toasts.some((x) => x.includes("Ollama gave an unreadable answer")));

    const mock = installMock({ onRequest: (n) => (n === 4 ? httpError() : null) });
    await assert.rejects(classifyExistingGroupsBatch(makeTabs(500), rules, HOST, MODEL), /Ollama classify/);
    assert.equal(mock.requests.length, 4);
  });
});

// ─── Click handler: Pass 1 preserved, partial Ollama results never applied ───

const clickSetup = (t, prefs = {}) => {
  const toasts = setup(t, {
    [CONFIG.AI_ENGINE_PREF]: "ollama",
    [CONFIG.AI_EXISTING_BEHAVIOR_PREF]: "transient",
    [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "transient",
    [CONFIG.AI_OLLAMA_BATCH_SIZE_PREF]: "2",
    [CONFIG.RULES_PREF]: JSON.stringify([{ name: "Dev", domains: ["github.com"], titleTerms: [] }]),
    ...prefs,
  });
  const env = createFakeZenEnv({ workspaces: ["ws-a"], activeWorkspace: "ws-a" });
  const restoreEnv = env.install();
  t.after(() => {
    resetActiveRunForTests();
    restoreEnv();
  });
  const devTab = env.addTab("ws-a", { url: "https://github.com/org/repo", title: "Repo" });
  const others = [1, 2, 3, 4, 5].map((i) => env.addTab("ws-a", { url: `https://t${i}.test/`, title: `Page ${i}` }));
  return { env, toasts, devTab, others };
};

const alphaAnswer = (req) => Object.fromEntries(req.tabs.map((x) => [x.n, "Alpha"]));

describe("handleOrganizeClick with batched Ollama", () => {
  it("applies one coalesced group across all batches", async (t) => {
    const { devTab, others } = clickSetup(t);
    const mock = installMock({ answer: alphaAnswer });
    await handleOrganizeClick({ now: () => 1000 });
    assert.deepEqual(mock.classify().map((r) => r.tabs.length), [2, 2, 1]);
    const alpha = findGroupByLabel("Alpha", "ws-a");
    assert.ok(alpha);
    for (const tab of others) assert.equal(alpha.contains(tab), true);
    assert.equal(findGroupByLabel("Dev", "ws-a").contains(devTab), true);
  });

  it("a later-batch error keeps Pass 1 and applies none of the earlier Ollama assignments", async (t) => {
    const { devTab, toasts } = clickSetup(t);
    const mock = installMock({ answer: alphaAnswer, onRequest: (n) => (n === 2 ? httpError() : null) });
    await handleOrganizeClick({ now: () => 1000 });
    assert.equal(mock.requests.length, 2);
    assert.equal(findGroupByLabel("Alpha", "ws-a"), null);
    assert.equal(findGroupByLabel("Dev", "ws-a").contains(devTab), true);
    assert.ok(toasts.some((x) => x.includes("Ollama could not finish")));
  });

  it("cancelling during a later batch keeps Pass 1 and applies none of the earlier Ollama assignments", async (t) => {
    const { devTab } = clickSetup(t);
    const second = createDeferred();
    const mock = installMock({
      answer: alphaAnswer,
      onRequest: (n, opts) => {
        if (n !== 2) return null;
        second.resolve();
        return waitForAbort(opts);
      },
    });
    const run = handleOrganizeClick({ now: () => 1000 });
    await second.promise;
    await handleOrganizeClick({ now: () => 1400 });
    await run;
    assert.equal(mock.requests.length, 2);
    assert.equal(findGroupByLabel("Alpha", "ws-a"), null);
    assert.equal(findGroupByLabel("Dev", "ws-a").contains(devTab), true);
  });
});

// ─── Preview modal re-assign targets ─────────────────────────────────────────

const click = (el) => el.dispatchEvent({ type: "click", target: el, preventDefault() {}, stopPropagation() {} });
const waitFor = async (cond, what) => {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
};

const reassignKinds = {
  new: { marker: "Look at all these browser tabs", answer: "Beta", failToast: "Ollama could not finish" },
  existing: { marker: "Categorize each browser tab", answer: "Dev", failToast: "Ollama could not finish" },
  planned: { marker: "Categorize each browser tab", answer: "Alpha", failToast: "Ollama could not finish" },
};

describe("preview Re-assign with batched Ollama", () => {
  for (const [mode, kind] of Object.entries(reassignKinds)) {
    it(`Re-assign to ${mode}: batches sequentially, and a failed batch keeps the plan and pending tabs for retry`, async (t) => {
      const { env, toasts } = clickSetup(t, {
        [CONFIG.AI_EXISTING_BEHAVIOR_PREF]: DEFAULT_AI_EXISTING_BEHAVIOR,
        [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: DEFAULT_AI_NEW_GROUP_BEHAVIOR,
      });
      const prevError = console.error;
      console.error = () => {};
      t.after(() => { console.error = prevError; });

      let dialog = null;
      stubModalDialogs(env, (el) => { dialog = el; });

      let failNext = false;
      let roundRequests = 0;
      const mock = installMock({
        answer: (req) => {
          const reassign = req.prompt.includes(kind.marker);
          const pick = (x) => (reassign ? kind.answer : hostId(x.host) <= 2 ? "Alpha" : "skipped");
          return Object.fromEntries(req.tabs.map((x) => [x.n, pick(x)]));
        },
        onRequest: (n, _opts, req) => {
          if (!req.prompt.includes(kind.marker)) return null;
          roundRequests++;
          return failNext && roundRequests === 2 ? httpError() : null;
        },
      });

      const run = handleOrganizeClick({ now: () => 1000 });
      await waitFor(() => dialog, "preview modal");
      const label = () => dialog.querySelector(".pm-reassign-label").textContent;
      const status = () => dialog.querySelector(".pm-reassign-bar").querySelector("[aria-live]")?.textContent || "";
      const button = dialog.querySelector(`[data-pm-reassign="${mode}"]`);
      assert.match(label(), /Try sorting 3 tabs that stay in place into:/);
      assert.deepEqual(mock.classify().map((r) => r.tabs.length), [2, 2, 1]);

      // Failure: second reassign batch errors -> toast, preview and pending tabs survive.
      failNext = true;
      const before = mock.requests.length;
      click(button);
      await waitFor(() => !button.classList.contains("is-busy") && mock.requests.length > before, "failed re-assign");
      assert.equal(roundRequests, 2);
      assert.ok(toasts.some((x) => x.includes(kind.failToast)), toasts.join("|"));
      assert.match(label(), /Try sorting 3 tabs that stay in place into:/);
      assert.ok(dialog.querySelector('[data-pm-toggle-group="Alpha"]'), "plan still shows Alpha");
      assert.doesNotMatch(status(), /^Sorted/);

      // Retry succeeds in two sequential batches (2 then 1) and consumes the pending tabs.
      failNext = false;
      roundRequests = 0;
      const retryFrom = mock.requests.length;
      click(button);
      await waitFor(() => !button.classList.contains("is-busy") && roundRequests === 2, "retry");
      assert.deepEqual(mock.requests.slice(retryFrom).map((r) => r.tabs.length), [2, 1]);
      assert.equal(mock.maxInFlight, 1);
      await waitFor(() => dialog.querySelector(".pm-reassign-bar").hidden, "pending tabs consumed");

      click(dialog.querySelectorAll("button").find((b) => b.textContent === "Cancel"));
      await run;
    });
  }
});

describe("unanswered tabs and model-chosen names", () => {
  const long = "N".repeat(49);
  const tabs = ["t0", "t1", "t2", "t3"].map((id) => ({ hostname: `${id}.test`, title: id, url: `https://${id}.test/` }));

  for (const [label, targets] of [["unified", [{ name: "Dev", domains: [] }]], ["fresh", []]]) {
    it(`marks omitted and unusable ${label} answers unsorted, not skipped by the model`, async (t) => {
      setup(t);
      installMock({ answer: () => ({ 0: "News", 1: long, 2: "skipped" }) });
      const result = await unifiedClassifyOllama(tabs, targets, HOST, MODEL);
      assert.deepEqual(result.newGroups.map((g) => g.name), ["News"]);
      assert.deepEqual(result.skipped, [tabs[1], tabs[2], tabs[3]]);
      assert.deepEqual(result.unsorted, [tabs[1], tabs[3]]);
    });
  }

  it("gives a merge target the casing of the group or rule it names", async (t) => {
    setup(t);
    installMock({
      answer: () => ({ 0: "News", 1: "Food", 2: "Code", 3: "Code" }),
      onRequest: (_n, _opts, req) => req.merge && ndjson({ News: "food", Code: "DEV" }),
    });
    const result = await unifiedClassifyOllama(tabs, [{ name: "Dev", domains: [] }], HOST, MODEL);
    assert.deepEqual(result.newGroups.map((g) => [g.name, g.tabs.length]), [["Food", 2]]);
    assert.deepEqual(result.assignedToExisting.map((a) => a.groupName), ["Dev", "Dev"]);
  });

  it("ignores an over-long or control-character merge target", async (t) => {
    setup(t);
    installMock({
      answer: () => ({ 0: "News", 1: "Food", 2: "Code", 3: "Code" }),
      onRequest: (_n, _opts, req) => req.merge && ndjson({ News: long, Food: "Bad\u0007name" }),
    });
    const result = await unifiedClassifyOllama(tabs, [], HOST, MODEL);
    assert.deepEqual(result.newGroups.map((g) => g.name).sort(), ["Code", "Food", "News"]);
  });
});
