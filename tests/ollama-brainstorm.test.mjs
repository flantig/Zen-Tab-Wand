import assert from "node:assert/strict";
import { reconcileBrainstorm } from "../modules/ollama-brainstorm.mjs";
import { describe, it } from "node:test";

import { proposalKeywords } from "../modules/brainstorm-keywords.mjs";
import { CONFIG } from "../modules/config.mjs";
import { handleOrganizeClick, resetActiveRunForTests } from "../modules/click-handler.mjs";
import { buildBrainstormClassifyPrompt } from "../modules/ollama-prompts.mjs";
import { runOllamaBrainstorm, classifyExistingGroupsBatch, runPass2Ollama } from "../modules/ollama.mjs";
import { checkOllamaThinking, ollamaGenerateJson } from "../modules/ollama-transport.mjs";
import { MERGE_FAILED_NOTE } from "../modules/preview-modal.mjs";
import { captureWorkspaceSnapshot } from "../modules/undo.mjs";
import { createDeferred, createFakeZenEnv } from "./helpers/fake-gbrowser.mjs";
import { installMockServices } from "./helpers/mock-prefs.mjs";

const MODEL = "thinking-test";
const TAB_GROUP = "tab-group";
const RULES = [{ name: "Saved", domains: ["saved.test"], titleTerms: ["Existing topic"] }];
const PREFS = {
  [CONFIG.AI_ENGINE_PREF]: "ollama",
  [CONFIG.AI_OLLAMA_MODEL_PREF]: MODEL,
  [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "brainstorm",
  [CONFIG.AI_OLLAMA_BATCH_SIZE_PREF]: "2",
  [CONFIG.RULES_PREF]: JSON.stringify(RULES),
  [CONFIG.SKIP_DOMAINS_PREF]: JSON.stringify(["skip.test"]),
};

const json = (value) => ({ ok: true, json: async () => value });
const stream = (response) => ({
  ok: true,
  body: new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      for (const item of [{ thinking: '{"wrong":"private"}' }, { response, done: true }]) {
        controller.enqueue(encoder.encode(JSON.stringify(item) + "\n"));
      }
      controller.close();
    },
  }),
});

// Non-streamed requests read `json()`; streamed ones read the NDJSON body.
const reply = (request, response) => request.stream ? stream(response) : json({ response });

/** Give fake preview dialogs the open and close calls Gecko provides. */
const stubDialogs = (env, onShow = () => {}) => {
  const create = env.document.createElementNS.bind(env.document);
  env.document.createElementNS = (namespace, tag) => {
    const element = create(namespace, tag);
    element.focus = () => {};
    if (tag === "dialog") {
      element.showModal = () => {
        onShow();
        element.open = true;
      };
      element.close = () => { element.open = false; };
    }
    return element;
  };
};

const setup = (t, extraPrefs = {}) => {
  const fetch = globalThis.fetch;
  const { prefs, restore } = installMockServices({ ...PREFS, ...extraPrefs });
  t.after(() => {
    globalThis.fetch = fetch;
    restore();
  });
  return prefs;
};

const rowsOf = (prompt) => prompt.split("\n").filter((line) => line.startsWith("[")).map(JSON.parse);
const isClassify = (prompt) => prompt.startsWith("Brainstorm classification");

describe("Ollama Brainstorm", () => {
  it("uses advertised Thinking controls and streams only the final answer", async (t) => {
    setup(t);
    const shown = [
      { thinking: { values: ["low", "medium", "high"], default: "medium" } },
      { thinking: { values: [false, true], default: false } },
      { thinking: { values: ["off", "high"], default: "off" } },
      { thinking: { values: [false] }, capabilities: ["thinking"] },
      { capabilities: ["thinking"] },
      {},
    ];
    globalThis.fetch = async () => json(shown.shift());
    for (const expected of [
      { think: "medium" }, { think: true }, { think: "high" }, { unsupported: true }, { think: true }, {},
    ]) {
      assert.deepEqual(await checkOllamaThinking("localhost", MODEL), expected);
    }

    const requests = [];
    globalThis.fetch = async (_url, opts) => {
      const body = JSON.parse(opts.body);
      requests.push(body);
      return body.think ? stream('```json\n{"0":"Cooking"}\n```')
        : json({ response: '{"0":"Cooking"}' });
    };
    const deltas = [];
    const think = await ollamaGenerateJson("localhost", MODEL, "test", undefined, {
      think: "medium", onResponseDelta: (delta) => deltas.push(delta),
    });
    const normal = await ollamaGenerateJson("localhost", MODEL, "test");
    assert.deepEqual(think, normal);
    assert.equal(think.parsed["0"], "Cooking");
    assert.doesNotMatch(deltas.join(""), /private/);
    assert.equal(requests[0].think, "medium");
    assert.equal(requests[0].stream, true);
    assert.equal("format" in requests[0], false);
    assert.equal(requests[1].think, false);
    assert.equal(requests[1].format, "json");
    globalThis.fetch = async () => json({ response: '{"0":"Cooking"}' });
    assert.equal((await ollamaGenerateJson("localhost", MODEL, "test", undefined, { think: true })).errorType, "thinking");
  });

  it("ranks bounded keywords from titles and supplied descriptions", () => {
    const words = proposalKeywords([
      { tabs: [{ title: "C++ beginner article about pointers" }, { title: "C++ article", description: "pointers and allocation" }] },
      { tabs: [{ title: "Sushi article for beginners" }, { title: "Sushi rolls" }] },
      { tabs: [{ title: Array.from({ length: 20 }, (_, index) => `ünïcödé${index}`).join(" ") }] },
    ]);
    assert.deepEqual(words[0].slice(0, 2), ["c++", "pointers"]);
    assert.ok(words[0].includes("allocation"));
    assert.ok(!words[0].includes("about"));
    for (const list of words) {
      assert.ok(list.length <= 6);
      assert.ok(Buffer.byteLength(JSON.stringify(list)) <= 84);
    }
  });

  it("mentions saved IDs in the classify prompt only when destinations exist", () => {
    const rows = [[0, "a.test", "A"]];
    const bare = buildBrainstormClassifyPrompt(rows, []);
    assert.doesNotMatch(bare, /saved|s0/i);
    assert.match(bare, /^- Give the tab a new topic name\./m);
    assert.match(bare, /\{"0":"Cooking","1":"Cooking"/);
    const saved = buildBrainstormClassifyPrompt(rows, [{ summary: ["s0", "Saved", []] }]);
    for (const text of ["- Use a saved destination ID", "Saved destinations [ID", "When no saved destination fits",
      "a saved match, ", '{"0":"s0"', '["s0","Saved",[]]']) {
      assert.ok(saved.includes(text), text);
    }
  });

  for (const abort of [false, true]) {
    it(abort ? "stops between the last classification and the final pass"
      : "classifies without Thinking and reconciles bounded keywords with it", async (t) => {
      setup(t, { [CONFIG.AI_OLLAMA_BATCH_SIZE_PREF]: "50" });
      const tabs = Array.from({ length: 120 }, (_, index) => ({
        title: `Sourdough secret${index} baking`, hostname: `h${String(index).padStart(3, "0")}.test`,
      }));
      const controller = new AbortController();
      const requests = [];
      globalThis.fetch = async (url, opts) => {
        if (url.endsWith("/api/show")) return json({ thinking: { values: ["low", "high"], default: "high" } });
        const request = JSON.parse(opts.body);
        requests.push(request);
        if (!isClassify(request.prompt)) return stream('{"p0":"Baking","p1":"Baking","p2":"Baking"}');
        if (abort && requests.length === 3) controller.abort();
        // No Thinking events: fast classification must accept plain JSON.
        return json({ response: JSON.stringify(Object.fromEntries(rowsOf(request.prompt).map(([id]) => [id, "Bread"]))) });
      };
      const result = await runOllamaBrainstorm(tabs, [], { signal: controller.signal });
      const classify = requests.filter(({ prompt }) => isClassify(prompt));
      assert.deepEqual(classify.map(({ prompt }) => rowsOf(prompt).length), [50, 50, 20]);
      assert.ok(classify.every(({ think, format }) => think === false && format === "json"));
      if (abort) {
        assert.equal(result.aborted, true);
        assert.equal(requests.length, 3);
        return;
      }
      assert.equal(requests.length, 4);
      const final = requests[3];
      assert.equal(final.think, "high");
      assert.equal("format" in final, false);
      assert.match(final.prompt, /distinctive keywords\]:/);
      assert.match(final.prompt, /Favor a broad, coherent topic/);
      assert.doesNotMatch(final.prompt, /Sourdough|h\d{3}\.test/);
      const rows = rowsOf(final.prompt);
      assert.deepEqual(rows.map(([id, name, count, words]) => [id, name, count, words.length]),
        [["p0", "Bread", 120, 6]]);
      // No saved rules: no saved-destination block or saved-ID wording.
      assert.doesNotMatch(final.prompt, /saved/i);
      assert.deepEqual(result.newGroups, [{ name: "Baking", tabs }]);
    });
  }

  it("bounds every prompt, reconciles across batches, and preserves memberships across windows", async (t) => {
    setup(t, { [CONFIG.AI_OLLAMA_BATCH_SIZE_PREF]: "9999" });
    const huge = "x".repeat(2800);
    const rules = [
      ...RULES,
      ...Array.from({ length: 90 }, (_, index) => ({ name: `Extra ${index} ${huge}`, domains: [huge] })),
    ];
    const tabs = Array.from({ length: 120 }, (_, index) => ({
      title: `Page ${index} ${huge}`,
      hostname: `h${index}.test${huge}`,
    }));
    tabs[119].hostname = "saved.test";
    let active = 0;
    let maxActive = 0;
    const classifications = [];
    const windows = [];
    globalThis.fetch = async (url, opts) => {
      const request = JSON.parse(opts.body);
      assert.equal(request.model, MODEL);
      if (url.endsWith("/api/show")) return json({ capabilities: ["thinking"] });
      assert.equal(request.think, !isClassify(request.prompt));
      assert.ok(request.prompt.length < 12000);
      const rows = rowsOf(request.prompt);
      assert.ok(rows.filter(([id]) => /^s\d+$/.test(String(id))).length <= 12);
      assert.match(request.prompt, /Existing topic/);
      maxActive = Math.max(maxActive, ++active);
      await new Promise((done) => setImmediate(done));
      active--;
      if (isClassify(request.prompt)) {
        const candidates = rows.filter(([id]) => typeof id === "number");
        assert.ok(candidates.length <= 50);
        classifications.push(candidates);
        return reply(request, JSON.stringify(Object.fromEntries(candidates.map(([id, , title]) => [
          id, title.startsWith("Page 119 ") ? "s0" : title.split(" ").slice(0, 2).join(" "),
        ]))));
      }
      const ids = rows.filter(([id]) => id.startsWith("p")).map(([id]) => id);
      assert.ok(ids.length <= 48);
      windows.push(ids);
      const linked = ids.filter((id) => ["p0", "p50", "p100"].includes(id));
      return stream(JSON.stringify({ ...Object.fromEntries(linked.map((id) => [id, "Shared"])), p999: "Fabricated" }));
    };

    const result = await runOllamaBrainstorm(tabs, rules);
    assert.equal(maxActive, 1);
    assert.deepEqual(classifications.map((batch) => batch.length), [50, 50, 20]);
    assert.deepEqual(windows.flat(), tabs.map((_, index) => `p${index}`));
    assert.deepEqual(result.newGroups.find(({ name }) => name === "Shared").tabs, [tabs[0], tabs[50], tabs[100]]);
    assert.deepEqual(result.assignedToExisting, [{ tabInfo: tabs[119], groupName: "Saved" }]);
    assert.ok(!result.newGroups.some(({ name }) => name === "Fabricated"));
    const assigned = result.newGroups.flatMap(({ tabs: members }) => members)
      .concat(result.assignedToExisting.map(({ tabInfo }) => tabInfo), result.skipped);
    assert.equal(assigned.length, tabs.length);
    assert.deepEqual(new Set(assigned), new Set(tabs));
  });

  for (const outcome of [
    "apply", "cancel", "stop", "unsupported", "unreachable", "failed", "open-failed",
    "approve", "expired", "expired-during-inference", "stale",
  ]) {
    it(`leaves the workspace untouched before ${outcome}`, async (t) => {
      const prefs = setup(t, { [CONFIG.AI_EXISTING_BEHAVIOR_PREF]: "always-add", [CONFIG.STRICT_RULES_PREF]: true });
      const rulesObservers = new Set();
      const addObserver = prefs.addObserver.bind(prefs);
      const removeObserver = prefs.removeObserver.bind(prefs);
      prefs.addObserver = (key, observer) => {
        if (key === CONFIG.RULES_PREF) rulesObservers.add(observer);
        addObserver(key, observer);
      };
      prefs.removeObserver = (key, observer) => {
        if (key === CONFIG.RULES_PREF) rulesObservers.delete(observer);
        removeObserver(key, observer);
      };
      const env = createFakeZenEnv({ workspaces: ["ws-a"], activeWorkspace: "ws-a" });
      const restore = env.install();
      stubDialogs(env, () => {
        if (outcome === "open-failed") throw new Error("test preview failed to open");
      });
      t.after(() => { resetActiveRunForTests(); restore(); });
      const prior = env.addGroup("ws-a", { label: "Old" });
      const duplicate = env.addGroup("ws-a", { label: "Old" });
      const ruleMatch = env.addTab("ws-a", { url: "https://saved.test/a", group: prior });
      const second = env.addTab("ws-a", { url: "https://second.test/a", group: duplicate });
      const third = env.addTab("ws-a", { url: "https://third.test/a" });
      const excluded = env.addTab("ws-a", { url: "https://skip.test/a", group: prior });
      const expiredDuringInference = outcome === "expired-during-inference";
      const reviewTest = expiredDuringInference || ["approve", "expired", "stale"].includes(outcome);
      if (reviewTest) {
        env.addTab("ws-a", { url: "moz-extension://study-extension/a" });
        env.addTab("ws-a", { url: "moz-extension://saved-extension/a" });
      }
      const unchecked = reviewTest && env.addTab("ws-a", { url: "https://extra.test/a" });
      const kept = reviewTest && env.addTab("ws-a", { url: "https://kept.test/a", group: duplicate });
      const dropped = reviewTest && env.addTab("ws-a", { url: "https://dropped.test/a", group: duplicate });
      const before = captureWorkspaceSnapshot("ws-a").signature;
      const generationStarted = createDeferred();
      const releaseGeneration = createDeferred();
      const generated = [];
      globalThis.fetch = async (url, opts) => {
        if (url.endsWith("/api/show")) {
          if (outcome === "unreachable") throw new Error("offline");
          return json({ capabilities: outcome === "unsupported" ? [] : ["thinking"] });
        }

        const { prompt } = JSON.parse(opts.body);
        generated.push(prompt);
        generationStarted.resolve();
        if (expiredDuringInference && generated.length === 1) await releaseGeneration.promise;
        if (outcome === "stop") {
          return new Promise((_resolve, reject) => {
            opts.signal.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")));
          });
        }
        if (outcome === "failed") return { ok: false, status: 500, text: async () => "generation failed" };
        if (!isClassify(prompt)) {
          return stream(reviewTest ? "{}" : '{"p0":"Research","p1":"s0","p2":"Research"}');
        }
        if (reviewTest) {
          const targets = {
            "saved.test": "s0", "second.test": "s0", "extra.test": "s0",
            "third.test": "Study", "kept.test": "skipped", "dropped.test": "Dropped",
            "study-extension": "Study", "saved-extension": "s0",
          };
          return stream(JSON.stringify(Object.fromEntries(rowsOf(prompt)
            .filter(([id]) => typeof id === "number")
            .map(([id, host]) => [id, targets[host]]))));
        }
        if (generated.length === 1) return stream('{"0":"Tech","1":"s0"}');
        return stream('{"0":"Study"}');
      };

      const run = handleOrganizeClick({ now: () => 1000 });
      if (expiredDuringInference) {
        await generationStarted.promise;
        prefs.setStringPref(CONFIG.RULES_PREF, "[]");
        prefs.setStringPref(CONFIG.RULES_PREF, JSON.stringify(RULES));
        releaseGeneration.resolve();
      }
      if (outcome === "apply" || outcome === "cancel" || reviewTest) {
        const dialog = await waitForPreview(env.document);
        assert.equal(env.document.querySelectorAll(".zao-preview-dialog").length, 1);
        assert.equal(captureWorkspaceSnapshot("ws-a").signature, before);
        assert.match(dialog.querySelector(".pm-footer-meta").textContent,
          expiredDuringInference ? /Group Rules changed/ : /No rules changed/);
        prefs.setStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, "auto-add");
        prefs.setStringPref(CONFIG.AI_TITLE_LEARNING_PREF, "review-save-simple");
        if (reviewTest) {
          dialog.querySelectorAll(".pm-row-toggle")
            .find((button) => button.getAttribute("data-pm-toggle-group") === "Dropped")
            .dispatchEvent({ type: "click" });
        }
        const chips = () => dialog.querySelectorAll("[data-pm-state]");
        const saveAlls = () => dialog.querySelectorAll(".pm-save-all");
        const chip = (host) => chips().find((el) => el.getAttribute("aria-label").startsWith(`${host},`));
        if (expiredDuringInference) {
          assert.equal(saveAlls().length, 0);
          chip("third.test").dispatchEvent({ type: "click", stopPropagation() {} });
          chip("third.test").dispatchEvent({ type: "click", stopPropagation() {} });
          assert.equal(chip("third.test").getAttribute("data-pm-state"), "move");
        } else if (reviewTest) {
          assert.ok(chips().every((el) => el.getAttribute("data-pm-state") !== "save"));
          // Already covered and non-web sites stay two-state: skip, then plain move.
          for (const host of ["saved.test", "study-extension"]) {
            chip(host).dispatchEvent({ type: "click", stopPropagation() {} });
            chip(host).dispatchEvent({ type: "click", stopPropagation() {} });
            assert.equal(chip(host).getAttribute("data-pm-state"), "move");
          }
          for (const host of ["third.test", "second.test"]) {
            chip(host).dispatchEvent({ type: "click", stopPropagation() {} });
            chip(host).dispatchEvent({ type: "click", stopPropagation() {} });
            assert.equal(chip(host).getAttribute("data-pm-state"), "save");
          }
          assert.match(dialog.querySelector(".pm-footer-meta").textContent, /2 rule changes selected/);
          if (outcome === "expired") {
            prefs.setStringPref(CONFIG.RULES_PREF, "[]");
            prefs.setStringPref(CONFIG.RULES_PREF, JSON.stringify(RULES));
            assert.match(dialog.querySelector(".pm-footer-meta").textContent, /Group Rules changed/);
          } else if (outcome === "stale") {
            third.linkedBrowser.currentURI.spec = "https://changed.test/a";
            second.linkedBrowser.currentURI.spec = "https://changed.test/b";
          }
        }
        const action = outcome === "cancel" ? "cancel" : "apply";
        dialog.querySelector(`.zao-preview-btn-${action}`).dispatchEvent({ type: "click" });
      } else if (outcome === "stop") {
        await generationStarted.promise;
        await handleOrganizeClick({ now: () => 1500 });
      }
      if (outcome === "open-failed") await assert.rejects(run, /test preview failed to open/);
      else await run;
      assert.equal(rulesObservers.size, 0);
      assert.equal(env.document.querySelector(".zao-preview-dialog"), null);
      const updatedRules = JSON.parse(prefs.getStringPref(CONFIG.RULES_PREF));
      if (outcome === "approve") {
        assert.deepEqual(updatedRules[0], { ...RULES[0], domains: ["saved.test", "second.test"] });
        assert.equal(updatedRules[1].name, "Study");
        assert.deepEqual(updatedRules[1].domains, ["third.test"]);
        assert.equal(updatedRules.length, 2);
      } else {
        assert.deepEqual(updatedRules, RULES);
      }
      // An unreachable or failing daemon stops after the first batch's three attempts.
      if (outcome === "failed") assert.equal(generated.length, 3);
      if (outcome === "apply") {
        assert.equal(generated.length, 3);
        assert.ok(generated[0].includes('"saved.test"'));
        assert.ok(generated.slice(0, 2).every((prompt) => !prompt.includes('"skip.test"')));
        const group = (name) => env.document.querySelectorAll(TAB_GROUP)
          .find((entry) => entry.getAttribute("label") === name);
        assert.ok(group("Research").contains(ruleMatch));
        assert.ok(group("Research").contains(third));
        assert.ok(group("Saved").contains(second));
        assert.ok(prior.contains(excluded));
      } else if (reviewTest) {
        assert.ok(duplicate.contains(kept));
        assert.ok(duplicate.contains(dropped));
        assert.deepEqual(duplicate.querySelectorAll("tab").filter((tab) => tab === kept || tab === dropped), [kept, dropped]);
        assert.ok(prior.contains(excluded));
        const saved = env.document.querySelectorAll(TAB_GROUP)
          .find((entry) => entry.getAttribute("label") === "Saved");
        assert.ok(saved.contains(unchecked));
      } else {
        assert.equal(captureWorkspaceSnapshot("ws-a").signature, before);
      }
    });
  }

  for (const mode of ["thinking", "final", "reconcile", "unsupported"]) {
    it(`pins host, model and Thinking for each batch and merge in ${mode}`, async (t) => {
      const perBatch = mode !== "final";
      const finalPass = mode === "final" || mode === "reconcile";
      const host = "http://127.0.0.1:34911";
      const prefs = setup(t, {
        [CONFIG.AI_OLLAMA_CUSTOM_ACTIVE_PREF]: "custom",
        [CONFIG.AI_OLLAMA_CUSTOM_THINKING_PREF]: mode === "unsupported" ? "thinking" : mode,
        [CONFIG.AI_OLLAMA_HOST_PREF]: host,
        [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "fresh-categories",
      });
      const env = createFakeZenEnv({ workspaces: ["ws-a"], activeWorkspace: "ws-a" });
      const restore = env.install();
      t.after(() => { resetActiveRunForTests(); restore(); });
      for (const name of ["a", "b", "c", "d"]) env.addTab("ws-a", { url: `https://${name}.test/test` });

      const before = captureWorkspaceSnapshot("ws-a").signature;
      let checks = 0;
      let classified = 0;
      let merges = 0;
      let reconciliations = 0;
      const seen = [];
      globalThis.fetch = async (url, opts) => {
        seen.push([url, opts.body ? JSON.parse(opts.body) : {}]);
        if (url.endsWith("/api/show")) {
          checks++;
          if (mode === "unsupported") return json({ capabilities: [] });
          return json({ thinking: { values: ["high"], default: "high" } });
        }
        if (url.endsWith("/api/tags")) return json({ models: [{ name: MODEL }] });
        const { prompt, think } = JSON.parse(opts.body);
        // Ordinary requests stream only when they think; the final pass always does here.
        const reply = (text) => think ? stream(text) : json({ response: text });
        if (prompt.startsWith("Look at all these")) {
          classified++;
          prefs.setStringPref(CONFIG.AI_OLLAMA_HOST_PREF, "http://127.0.0.1:34912");
          prefs.setStringPref(CONFIG.AI_OLLAMA_MODEL_PREF, "different-model");
          return reply(JSON.stringify({ 0: `First ${classified}`, 1: `Second ${classified}` }));
        }
        if (prompt.startsWith("Review the proposed")) {
          merges++;
          return reply("{}");
        }
        reconciliations++;
        return stream('{"p0":"Related","p2":"Related"}');
      };

      await handleOrganizeClick({ now: () => 1000 });
      assert.equal(checks, 1);
      if (mode === "unsupported") {
        // Only the check itself: no readiness ping and no generate request.
        assert.equal(seen.length, 1);
        assert.equal(captureWorkspaceSnapshot("ws-a").signature, before);
        return;
      }
      assert.equal(classified, 2);
      assert.equal(merges, 2);
      assert.equal(reconciliations, finalPass ? 1 : 0);
      assert.ok(seen.every(([url]) => url.startsWith(host + "/")));
      const generation = seen.filter(([url]) => url.endsWith("/api/generate"));
      for (const [, request] of generation) {
        const thinks = request.prompt.startsWith("Look at all these") || request.prompt.startsWith("Review the proposed")
          ? perBatch : true;
        assert.equal(request.model, MODEL);
        assert.equal(request.think, thinks && "high");
        // Only requests without Thinking force temperature 0.
        assert.deepEqual(request.options, thinks ? { seed: 42 } : { temperature: 0, seed: 42 });
      }
      const related = env.document.querySelectorAll(TAB_GROUP)
        .find((group) => group.getAttribute("label") === "Related");
      if (finalPass) {
        assert.equal(related?.querySelectorAll("tab").length, 2);
      } else {
        assert.equal(related, undefined);
      }
    });
  }
});

describe("Ollama Shared group names", () => {
  const LINE = /Group names already used for other tabs, reuse one when it fits: (\[.*\])\n\nTabs/;
  const TIGHT = "Merge only groups about the same subject, such as synonyms or narrower forms of one topic. " +
    "Keep related but different subjects separate, even when one broad category could hold them.";
  const makeTabs = (length) => Array.from({ length }, (_, index) => ({
    hostname: `h${String(index).padStart(3, "0")}.test`, title: `Page ${index}`,
  }));
  const namesIn = (prompt) => {
    const found = prompt.match(LINE);
    return found && JSON.parse(found[1]);
  };

  for (const size of [250, 251]) {
    it(`Brainstorm ${size > 250 ? "shares" : "does not share"} names at ${size} tabs`, async (t) => {
      setup(t, { [CONFIG.AI_OLLAMA_BATCH_SIZE_PREF]: "50" });
      const classify = [];
      let final;
      let batch = 0;
      globalThis.fetch = async (url, opts) => {
        if (url.endsWith("/api/show")) return json({ capabilities: ["thinking"] });
        const request = JSON.parse(opts.body);
        if (!isClassify(request.prompt)) {
          final = request.prompt;
          return stream("{}");
        }
        classify.push(request.prompt);
        batch++;
        // Each batch coins fifty names, so the list outgrows its cap of 60 (the default).
        return json({ response: JSON.stringify(Object.fromEntries(
          rowsOf(request.prompt).map(([id]) => [id, `Topic ${batch}-${id % 50}`]),
        )) });
      };
      await runOllamaBrainstorm(makeTabs(size), []);
      assert.equal(namesIn(classify[0]), null);
      if (size === 250) {
        assert.ok(classify.every((prompt) => namesIn(prompt) === null));
        assert.match(final, /Favor a broad, coherent topic/);
        assert.equal(final.includes(TIGHT), false);
        return;
      }
      assert.equal(namesIn(classify[1]).length, 50);
      assert.equal(namesIn(classify[1])[0], "Topic 1-0");
      assert.equal(namesIn(classify.at(-1)).length, 60);
      assert.doesNotMatch(final, /Favor a broad/);
      assert.ok(final.endsWith("\n" + TIGHT));
    });
  }

  for (const shared of [true, false]) {
    for (const path of ["unified", "fresh", "existing"]) {
      it(`Custom ${path} batches ${shared ? "share" : "do not share"} names`, async (t) => {
        setup(t, {
          [CONFIG.AI_OLLAMA_BATCH_SIZE_PREF]: "1",
          [CONFIG.AI_OLLAMA_CUSTOM_ACTIVE_PREF]: "custom",
          [CONFIG.AI_OLLAMA_CUSTOM_GROUP_NAMES_PREF]: shared ? "shared" : "per-batch",
        });
        const prompts = [];
        let final;
        let batch = 0;
        globalThis.fetch = async (url, opts) => {
          const { prompt, think } = JSON.parse(opts.body);
          if (think) {
            final = prompt;
            return stream("{}");
          }
          prompts.push(prompt);
          batch++;
          const name = path === "existing" ? "Saved" : batch === 1 ? "First" : "x".repeat(60);
          return json({ response: JSON.stringify({ 0: name }) });
        };
        const tabs = makeTabs(3);
        const thinking = { host: "localhost", model: MODEL, think: false, finalThink: true };
        if (path === "existing") await classifyExistingGroupsBatch(tabs, RULES, "localhost", MODEL);
        else await runPass2Ollama(tabs, path === "fresh" ? [] : RULES, { thinking });
        const name = path === "existing" ? "Saved" : "First";
        assert.deepEqual(prompts.map(namesIn), shared ? [null, [name], [name]] : [null, null, null]);
        if (path !== "existing") assert.equal(final.endsWith("\n" + TIGHT), shared);
      });
    }
  }
});

describe("Ollama Custom final pass failure", () => {
  it("gives final pass assignments to saved groups a similarity for the run log", async (t) => {
    setup(t, { [CONFIG.AI_OLLAMA_BATCH_SIZE_PREF]: "1" });
    let batch = 0;
    globalThis.fetch = async (url, opts) => {
      const { prompt, think } = JSON.parse(opts.body);
      if (think) return stream('{"p0":"s0"}');
      return json({ response: prompt.startsWith("Review the proposed") ? "{}" : JSON.stringify({ 0: `Topic ${++batch}` }) });
    };
    const tabs = [{ hostname: "a.test", title: "A" }, { hostname: "b.test", title: "B" }];
    const result = await runPass2Ollama(tabs, RULES, {
      thinking: { host: "localhost", model: MODEL, think: false, finalThink: true },
    });
    assert.deepEqual(result.assignedToExisting, [{ tabInfo: tabs[0], groupName: "Saved", similarity: 1 }]);
  });

  for (const preview of [true, false]) {
    it(`keeps unmerged groups and ${preview ? "notes it in the preview" : "toasts without a preview"}`, async (t) => {
      setup(t, {
        [CONFIG.AI_OLLAMA_CUSTOM_ACTIVE_PREF]: "custom",
        [CONFIG.AI_OLLAMA_CUSTOM_THINKING_PREF]: "final",
        [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: preview ? "identify-only" : "fresh-categories",
      });
      const env = createFakeZenEnv({ workspaces: ["ws-a"], activeWorkspace: "ws-a" });
      const restore = env.install();
      const toasts = [];
      const originalWarn = console.warn;
      console.warn = (message) => toasts.push(String(message));
      t.after(() => { console.warn = originalWarn; resetActiveRunForTests(); restore(); });
      stubDialogs(env);
      for (const name of ["a", "b", "c", "d"]) env.addTab("ws-a", { url: `https://${name}.test/test` });

      let batch = 0;
      let finals = 0;
      globalThis.fetch = async (url, opts) => {
        if (url.endsWith("/api/show")) return json({ capabilities: ["thinking"] });
        if (url.endsWith("/api/tags")) return json({ models: [{ name: MODEL }] });
        const { prompt, think } = JSON.parse(opts.body);
        if (think) {
          finals++;
          return { ok: false, status: 500, text: async () => "boom" };
        }
        if (prompt.startsWith("Review the proposed")) return json({ response: "{}" });
        batch++;
        return json({ response: JSON.stringify({ 0: `First ${batch}`, 1: `Second ${batch}` }) });
      };

      const run = handleOrganizeClick({ now: () => 1000 });
      let note;
      if (preview) {
        for (let i = 0; i < 200 && !env.document.querySelector(".zao-preview-dialog"); i++) {
          await new Promise((done) => setTimeout(done, 10));
        }
        const dialog = env.document.querySelector(".zao-preview-dialog");
        note = dialog.querySelector(".pm-merge-note")?.textContent;
        dialog.querySelector(".zao-preview-btn-apply").dispatchEvent({ type: "click" });
      }
      await run;

      assert.equal(finals, 1);
      if (preview) assert.equal(note, MERGE_FAILED_NOTE);
      else {
        assert.ok(toasts.some((message) => message.includes(MERGE_FAILED_NOTE)));
        assert.equal(env.document.querySelectorAll(TAB_GROUP).length, 4);
      }
    });
  }
});

describe("Ollama Custom Thinking check in the click pipeline", () => {
  /** Click once over one rule-matched and two unmatched tabs, recording requests and toasts. */
  const click = async (t, mode, { batchSize, show }) => {
    setup(t, {
      [CONFIG.AI_OLLAMA_CUSTOM_ACTIVE_PREF]: "custom",
      [CONFIG.AI_OLLAMA_CUSTOM_THINKING_PREF]: mode,
      [CONFIG.AI_OLLAMA_BATCH_SIZE_PREF]: batchSize,
      [CONFIG.AI_EXISTING_BEHAVIOR_PREF]: "transient",
      [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "transient",
      [CONFIG.RULES_PREF]: JSON.stringify([{ name: "Dev", domains: ["github.com"] }]),
    });
    const env = createFakeZenEnv({ workspaces: ["ws-a"], activeWorkspace: "ws-a" });
    const restore = env.install();
    const toasts = [];
    const originalWarn = console.warn;
    console.warn = (...args) => toasts.push(args.join(" "));
    t.after(() => { console.warn = originalWarn; resetActiveRunForTests(); restore(); });
    const devTab = env.addTab("ws-a", { url: "https://github.com/repo", title: "Repo" });
    for (const name of ["a", "b"]) env.addTab("ws-a", { url: `https://${name}.test/`, title: name });
    const urls = [];
    const thinks = [];
    globalThis.fetch = async (url, opts) => {
      urls.push(url.replace(/^.*\/api\//, ""));
      if (url.endsWith("/api/show")) return show();
      if (url.endsWith("/api/tags")) return json({ models: [{ name: MODEL }] });
      thinks.push(JSON.parse(opts.body).think);
      return json({ response: JSON.stringify({ 0: "Topic", 1: "Topic" }) });
    };
    await handleOrganizeClick({ now: () => 1000 });
    const groupOf = (label) => [...env.document.querySelectorAll(TAB_GROUP)]
      .find((group) => group.getAttribute("label") === label);
    assert.equal(groupOf("Dev")?.contains(devTab), true, "rule sorting still applies");
    return { urls, thinks, toasts, groupOf };
  };

  for (const mode of ["thinking", "final", "reconcile"]) {
    it(`skips only the AI step when the ${mode} check cannot reach Ollama`, async (t) => {
      const { urls, toasts, groupOf } = await click(t, mode, {
        batchSize: "1", show: () => { throw new TypeError("fetch failed"); },
      });
      assert.deepEqual(urls, ["show"]);
      assert.ok(toasts.some((message) => message.includes("Could not verify Thinking")));
      assert.equal(groupOf("Topic"), undefined);
    });
  }

  it("runs a single-batch Final pass without the check", async (t) => {
    const { urls, thinks, groupOf } = await click(t, "final", {
      batchSize: "2", show: () => json({ capabilities: [] }),
    });
    assert.equal(urls.includes("show"), false);
    assert.deepEqual(thinks, [false]);
    assert.ok(groupOf("Topic"));
  });
});

describe("Ollama Brainstorm resilience", () => {
  const TABS = ["a", "b", "c", "d"].map((name) => ({ hostname: `${name}.test`, title: `Page ${name}` }));
  const hosts = (tabs) => tabs.map(({ hostname }) => hostname);
  const idsOf = (prompt) => rowsOf(prompt).filter(([id]) => typeof id === "number").map(([id]) => id);

  /** Run Brainstorm over mocked replies; a reply is a mapping, raw text, or an HTTP status. */
  const run = async (t, { classify, reconcile = () => ({}), tabs = TABS, rules = [], prefs, signal }) => {
    setup(t, { [CONFIG.AI_OLLAMA_BATCH_SIZE_PREF]: "50", ...prefs });
    const sent = [];
    const answer = (request, value) => typeof value === "number"
      ? { ok: false, status: value, text: async () => "boom" }
      : value instanceof Response ? value : reply(request, typeof value === "string" ? value : JSON.stringify(value));
    globalThis.fetch = async (url, opts) => {
      if (url.endsWith("/api/show")) return json({ capabilities: ["thinking"] });
      const request = JSON.parse(opts.body);
      sent.push(request);
      const attempts = sent.filter(({ prompt }) => isClassify(prompt)).length;
      return answer(request, isClassify(request.prompt)
        ? classify(attempts, request.prompt) : reconcile(request.prompt));
    };
    return { result: await runOllamaBrainstorm(tabs, rules, { signal }), sent };
  };

  it("retries only unresolved rows with fresh seeds until the third attempt succeeds", async (t) => {
    const replies = [
      { 0: "s0", 1: "Bread", 2: "s9" },
      "not json",
      { 0: "Overwritten", 2: "none", 3: "Bread", 99: "Extra" },
    ];
    const { result, sent } = await run(t, {
      rules: [{ name: "Saved", domains: ["a.test"] }], classify: (attempt) => replies[attempt - 1],
    });
    const [first, second, third, merge] = sent;
    assert.deepEqual([first, second, third].map(({ prompt }) => idsOf(prompt)), [[0, 1, 2, 3], [2, 3], [2, 3]]);
    assert.doesNotMatch(first.prompt, /already chosen/);
    assert.match(third.prompt, /already chosen in this batch[^\n]*\["s0","Bread"\]/);
    assert.match(third.prompt, /\["s0","Saved"/);
    assert.deepEqual(sent.map(({ options }) => options),
      [{ temperature: 0, seed: 42 }, { seed: 43 }, { seed: 44 }, { seed: 42 }]);
    assert.equal(merge.think, true);
    assert.deepEqual(hosts(result.skipped), ["c.test"]);
    assert.deepEqual(result.unsorted, []);
    assert.deepEqual(hosts(result.assignedToExisting.map(({ tabInfo }) => tabInfo)), ["a.test"]);
    assert.deepEqual(hosts(result.newGroups[0].tabs), ["b.test", "d.test"]);
    assert.equal(result.mergeFailed, undefined);
  });

  it("leaves exhausted rows and their duplicates unsorted, never in a group", async (t) => {
    const tabs = [...TABS, { ...TABS[3] }];
    const { result, sent } = await run(t, {
      tabs, classify: (attempt) => (attempt === 1 ? { 0: "Bread", 1: "none", 2: "skipped" } : {}),
    });
    assert.equal(sent.filter(({ prompt }) => isClassify(prompt)).length, 3);
    assert.deepEqual(result.unsorted, [tabs[3], tabs[4]]);
    assert.deepEqual(result.skipped, [tabs[1], tabs[2], tabs[3], tabs[4]]);
    assert.deepEqual(result.newGroups, [{ name: "Bread", tabs: [tabs[0]] }]);
  });

  it("fails the run only when no batch gets a valid answer", async (t) => {
    const tabs = TABS.slice(0, 2);
    const prefs = { [CONFIG.AI_OLLAMA_BATCH_SIZE_PREF]: "1" };
    // Batch 1 is unreadable but answered by HTTP, so batch 2 still runs and saves the plan.
    const partial = await run(t, {
      tabs, prefs, classify: (attempt) => (attempt > 3 ? { 0: "Bread" } : "not json"),
    });
    assert.deepEqual(partial.result.unsorted, [tabs[0]]);
    assert.equal(partial.result.failed, undefined);
    const none = await run(t, { tabs, prefs, classify: () => "not json" });
    assert.match(none.result.failed, /Invalid/);
    assert.equal(none.sent.length, 6);
    const unreachable = await run(t, { tabs, prefs, classify: () => 500 });
    assert.match(unreachable.result.failed, /HTTP 500/);
    assert.equal(unreachable.sent.length, 3);
  });

  it("keeps going when the first batch gets HTTP replies that fail mid-stream", async (t) => {
    const { result, sent } = await run(t, {
      tabs: TABS.slice(0, 2), prefs: { [CONFIG.AI_OLLAMA_BATCH_SIZE_PREF]: "1" },
      classify: (attempt) => (attempt > 3 ? { 0: "Bread" } : new Response('{"error":"stalled"}\n')),
    });
    assert.equal(result.failed, undefined);
    assert.deepEqual(result.unsorted, [TABS[0]]);
    assert.equal(sent.filter(({ prompt }) => isClassify(prompt)).length, 4);
  });

  for (const stage of ["a retry", "the final merge"]) {
    it(`stops when aborted during ${stage}`, async (t) => {
      const controller = new AbortController();
      const abort = () => {
        controller.abort();
        return 500;
      };
      const { result, sent } = await run(t, {
        signal: controller.signal,
        classify: (attempt) => (stage === "a retry" ? (attempt === 2 ? abort() : {}) : { 0: "A", 1: "B", 2: "C", 3: "D" }),
        reconcile: abort,
      });
      assert.equal(result.aborted, true);
      assert.equal(sent.length, 2);
    });
  }

  it("keeps original names when the final merge fails", async (t) => {
    const { result } = await run(t, {
      classify: () => ({ 0: "Bread", 1: "bread", 2: "Travel", 3: "none" }), reconcile: () => 500,
    });
    assert.equal(result.mergeFailed, true);
    assert.equal(result.failed, undefined);
    assert.deepEqual(result.newGroups.map(({ name, tabs }) => [name, hosts(tabs)]),
      [["Bread", ["a.test", "b.test"]], ["Travel", ["c.test"]]]);
  });
});

const waitForPreview = async (doc) => {
  for (let attempt = 0; attempt < 30; attempt++) {
    const dialog = doc.querySelector(".zao-preview-dialog");
    if (dialog) return dialog;
    await new Promise((done) => setImmediate(done));
  }
  throw new Error("Preview did not open");
};

describe("reconcileBrainstorm duplicate names", () => {
  it("sends equal names as one proposal with every membership and keyword", async () => {
    const tab = (title) => ({ title, hostname: `${title}.test` });
    const [first, second, third] = [tab("sourdough"), tab("brioche"), tab("sushi")];
    const batches = [
      { proposals: [{ name: "Bread", tabs: [first] }, { name: "Fish", tabs: [third] }], skipped: [] },
      { proposals: [{ name: "bread", tabs: [second] }], skipped: [] },
    ];
    let prompt;
    const plan = await reconcileBrainstorm(batches, [], async (text) => { prompt = text; return {}; }, { keywords: true });
    const rows = prompt.split("\n").filter((line) => line.startsWith("[")).map(JSON.parse);
    assert.deepEqual(rows.map(([, name, count]) => [name, count]), [["Bread", 2], ["Fish", 1]]);
    assert.ok(rows[0][3].includes("sourdough") && rows[0][3].includes("brioche"));
    assert.deepEqual(plan.newGroups[0], { name: "Bread", tabs: [first, second] });
  });
});
