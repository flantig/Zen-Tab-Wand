import test from "node:test";
import assert from "node:assert/strict";
import {
  SNIPPET_MAX_CHARS,
  isTabLoaded,
  deduplicatePreferLoaded,
  selectHostnameRepresentatives,
  formatPageSnippet,
  extractTabSnippet,
  extractTabSnippets,
} from "../modules/page-meta.mjs";

const makeLoadedTab = ({
  url = "https://example.com/article",
  title = "Example Article",
  description = "",
  metaViewRows = [],
  sendQuery,
  getActor,
  currentWindowGlobal,
} = {}) => {
  const actor = {
    sendQuery: sendQuery || (async (msg) => {
      assert.equal(msg, "PageInfo:getData");
      return { metaViewRows, docInfo: {}, windowInfo: {} };
    }),
  };
  const winGlobal = currentWindowGlobal === undefined
    ? { getActor: getActor || ((name) => (name === "PageInfo" ? actor : null)) }
    : currentWindowGlobal;
  return {
    description,
    discarded: false,
    hasAttribute: () => false,
    getAttribute: (name) => (name === "label" ? title : ""),
    linkedBrowser: {
      currentURI: { spec: url },
      browsingContext: { currentWindowGlobal: winGlobal },
    },
  };
};

const makePendingTab = ({
  url = "https://example.com/pending",
  title = "Pending Tab",
  discarded = false,
  pending = true,
  onGetActor,
} = {}) => ({
  discarded,
  hasAttribute: (name) => (name === "pending" ? pending : false),
  getAttribute: (name) => (name === "label" ? title : ""),
  linkedBrowser: {
    currentURI: { spec: url },
    browsingContext: {
      currentWindowGlobal: {
        getActor: () => {
          onGetActor?.();
          throw new Error("Should never query actor on unloaded tab");
        },
      },
    },
  },
});

const makeInfo = (tab, overrides = {}) => ({
  url: tab.linkedBrowser.currentURI.spec,
  title: tab.getAttribute("label"),
  hostname: new URL(tab.linkedBrowser.currentURI.spec).hostname,
  _tab: tab,
  ...overrides,
});

test("Tier 1 extracts PageInfo metaViewRows and formats tagged snippet", async () => {
  const tab = makeLoadedTab({
    title: "My Tab Title",
    description: "Fallback tab description",
    metaViewRows: [
      ["", "ignored empty key"],
      ["og:type", ""],
      ["og:type", "article"],
      ["og:site_name", "Tech Press"],
      ["og:title", "Deep Dive into Local Metadata"],
      ["description", "Zero-network metadata extracted from PageInfo."],
      ["og:description", "Should lose to description"],
    ],
  });

  const snippet = await extractTabSnippet(makeInfo(tab), {
    fetchPlacesMeta: async () => {
      throw new Error("Should not hit Places when Tier 1 returned a description");
    },
  });

  assert.equal(
    snippet,
    "[type: article] [site: Tech Press] [topic: Deep Dive into Local Metadata] Zero-network metadata extracted from PageInfo."
  );
});

test("Tier 1 drops og:title topic when identical to tab title and supports twitter:description", async () => {
  const tab = makeLoadedTab({
    title: "Exact Match Title",
    metaViewRows: [
      ["og:type", "video"],
      ["og:title", "exact match title"],
      ["twitter:description", "Twitter fallback summary."],
    ],
  });

  const snippet = await extractTabSnippet(makeInfo(tab), {
    fetchPlacesMeta: async () => null,
  });

  assert.equal(snippet, "[type: video] Twitter fallback summary.");
});

test("Tier 1 does NOT leak stale cross-navigation tab.description when PageInfo succeeds without one", async () => {
  const tabEmptyMeta = makeLoadedTab({
    url: "https://site-b.example/page",
    title: "Site B",
    description: "Stale description from Site A",
    metaViewRows: [],
  });
  const tabSiteOnly = makeLoadedTab({
    url: "https://site-b.example/page",
    title: "Site B",
    description: "Stale description from Site A",
    metaViewRows: [["og:site_name", "Site B"]],
  });

  // Live PageInfo succeeded with empty metaViewRows; Places misses -> must return "".
  const emptyResult = await extractTabSnippet(makeInfo(tabEmptyMeta), {
    fetchPlacesMeta: async () => null,
  });
  assert.equal(emptyResult, "");

  // Live PageInfo succeeded with og:site_name only; Places supplies URL-keyed description.
  const placesCalls = [];
  const siteWithPlaces = await extractTabSnippet(makeInfo(tabSiteOnly), {
    fetchPlacesMeta: async (url) => {
      placesCalls.push(url);
      return { description: "Places description for Site B" };
    },
  });
  assert.deepEqual(placesCalls, ["https://site-b.example/page"]);
  assert.equal(siteWithPlaces, "[site: Site B] Places description for Site B");
});

test("Tier 1 falls back to URL-keyed Places before last-resort tab.description when PageInfo fails", async () => {
  const tab = makeLoadedTab({
    url: "https://example.com/fallback",
    description: "Last-resort tab description",
    getActor: () => {
      throw new Error("Actor unavailable");
    },
  });

  const withPlaces = await extractTabSnippet(makeInfo(tab), {
    fetchPlacesMeta: async () => ({ description: "URL-keyed Places wins" }),
  });
  assert.equal(withPlaces, "URL-keyed Places wins");

  const withoutPlaces = await extractTabSnippet(makeInfo(tab), {
    fetchPlacesMeta: async () => null,
  });
  assert.equal(withoutPlaces, "Last-resort tab description");
});

test("formatPageSnippet truncates final snippet at 400 characters", () => {
  const snippet = formatPageSnippet({
    ogType: "a".repeat(50),
    ogSiteName: "b".repeat(80),
    topic: "c".repeat(150),
    description: "d".repeat(300),
    title: "Unrelated Title",
  });

  assert.ok(snippet.length <= SNIPPET_MAX_CHARS);
  assert.equal(snippet.length, SNIPPET_MAX_CHARS);
  assert.ok(snippet.startsWith(`[type: ${"a".repeat(30)}]`));
});

test("Tier 1 Fission safety: null currentWindowGlobal, throwing getActor, rejecting/timing-out sendQuery degrade cleanly", async () => {
  const nullGlobalTab = makeLoadedTab({ currentWindowGlobal: null });
  const throwingActorTab = makeLoadedTab({
    getActor: () => {
      throw new Error("Actor unavailable during swap");
    },
  });
  const rejectingQueryTab = makeLoadedTab({
    sendQuery: async () => {
      throw new Error("Window destroyed");
    },
  });
  const slowQueryTab = makeLoadedTab({
    sendQuery: () => new Promise((resolve) => {
      const t = setTimeout(() => resolve({ metaViewRows: [["description", "Too late"]] }), 200);
      t.unref?.();
    }),
  });

  const placesFallback = async () => ({
    description: "Cached from Places",
    siteName: "Places Site",
  });

  for (const tab of [nullGlobalTab, throwingActorTab, rejectingQueryTab, slowQueryTab]) {
    const snippet = await extractTabSnippet(makeInfo(tab), {
      timeoutMs: 25,
      fetchPlacesMeta: placesFallback,
    });
    assert.equal(snippet, "[site: Places Site] Cached from Places");
  }

  // With no Places cache, degrading all the way to Tier 3 yields "".
  const empty = await extractTabSnippet(makeInfo(nullGlobalTab), {
    timeoutMs: 25,
    fetchPlacesMeta: async () => null,
  });
  assert.equal(empty, "");
});

test("Tier 2 XUL pending, discarded attribute, and null linkedPanel tabs never call getActor and read PlacesUtils.history.fetch", async () => {
  let actorCalled = false;
  const fetchedCalls = [];
  const prevPlaces = globalThis.PlacesUtils;
  globalThis.PlacesUtils = {
    history: {
      fetch: async (url, opts) => {
        fetchedCalls.push({ url, opts });
        return {
          description: "Stored history description",
          siteName: "History Site",
        };
      },
    },
  };

  try {
    const pendingTab = makePendingTab({
      url: "https://news.example/story",
      pending: true,
      discarded: false,
      onGetActor: () => { actorCalled = true; },
    });
    const xulDiscardedAttrTab = {
      hasAttribute: (name) => name === "discarded",
      getAttribute: (name) => (name === "label" ? "Discarded Attr Tab" : ""),
      linkedPanel: "panel-2",
      linkedBrowser: {
        currentURI: { spec: "https://shop.example/item" },
        browsingContext: {
          currentWindowGlobal: {
            getActor: () => {
              actorCalled = true;
              throw new Error("Should never query actor on discarded tab");
            },
          },
        },
      },
    };
    const nullPanelTab = {
      hasAttribute: () => false,
      getAttribute: (name) => (name === "label" ? "Null Panel Tab" : ""),
      linkedPanel: null,
      linkedBrowser: {
        currentURI: { spec: "https://docs.example/guide" },
        browsingContext: {
          currentWindowGlobal: {
            getActor: () => {
              actorCalled = true;
              throw new Error("Should never query actor on null linkedPanel tab");
            },
          },
        },
      },
    };
    const minimalNullPanelTab = { linkedPanel: null };
    const loadedPanelTab = {
      hasAttribute: () => false,
      linkedPanel: "panel-active",
    };

    assert.equal(isTabLoaded(pendingTab), false);
    assert.equal(isTabLoaded(xulDiscardedAttrTab), false);
    assert.equal(isTabLoaded(nullPanelTab), false);
    assert.equal(isTabLoaded(minimalNullPanelTab), false);
    assert.equal(isTabLoaded(loadedPanelTab), true);

    const s1 = await extractTabSnippet(makeInfo(pendingTab));
    const s2 = await extractTabSnippet(makeInfo(xulDiscardedAttrTab));
    const s3 = await extractTabSnippet(makeInfo(nullPanelTab));

    assert.equal(actorCalled, false);
    assert.equal(s1, "[site: History Site] Stored history description");
    assert.equal(s2, "[site: History Site] Stored history description");
    assert.equal(s3, "[site: History Site] Stored history description");
    assert.deepEqual(fetchedCalls, [
      { url: "https://news.example/story", opts: { includeMeta: true } },
      { url: "https://shop.example/item", opts: { includeMeta: true } },
      { url: "https://docs.example/guide", opts: { includeMeta: true } },
    ]);
  } finally {
    if (prevPlaces === undefined) delete globalThis.PlacesUtils;
    else globalThis.PlacesUtils = prevPlaces;
  }
});

test("Tier 3 returns empty string for uncached and non-http(s) tabs without URL slug synthesis", async () => {
  const uncachedTab = makePendingTab({ url: "https://docs.example/some-very-descriptive-slug" });
  const aboutTab = makeLoadedTab({ url: "about:preferences" });

  let placesCalled = false;
  const uncached = await extractTabSnippet(makeInfo(uncachedTab), {
    fetchPlacesMeta: async () => null,
  });
  const nonHttp = await extractTabSnippet(makeInfo(aboutTab), {
    fetchPlacesMeta: async () => {
      placesCalled = true;
      return { description: "Should never run" };
    },
  });

  assert.equal(uncached, "");
  assert.equal(nonHttp, "");
  assert.equal(placesCalled, false);
});

test("extractTabSnippets enforces concurrency cap, supports signal abort, and reports progress", async () => {
  const items = Array.from({ length: 8 }, (_, i) => ({
    url: `https://site${i}.example/page`,
    title: `Page ${i}`,
    hostname: `site${i}.example`,
    _tab: makeLoadedTab({
      url: `https://site${i}.example/page`,
      title: `Page ${i}`,
    }),
  }));

  let inFlight = 0;
  let maxInFlight = 0;
  const progressEvents = [];

  const snippets = await extractTabSnippets(items, {
    concurrency: 2,
    onProgress: (ev) => progressEvents.push(ev),
    getPageInfo: async (tab) => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight--;
      return { metaViewRows: [["description", `Desc for ${tab.getAttribute("label")}`]] };
    },
    fetchPlacesMeta: async () => null,
  });

  assert.equal(maxInFlight, 2);
  assert.equal(snippets.length, 8);
  assert.equal(snippets[0], "Desc for Page 0");
  assert.equal(snippets[7], "Desc for Page 7");
  assert.equal(progressEvents.length, 8);
  assert.deepEqual(progressEvents[0], { phase: "metadata", completed: 1, total: 8 });
  assert.deepEqual(progressEvents[7], { phase: "metadata", completed: 8, total: 8 });

  // Abort stops scheduling remaining tabs after the first item starts.
  const controller = new AbortController();
  let started = 0;
  const abortedProgress = [];
  const abortedResults = await extractTabSnippets(items, {
    concurrency: 1,
    signal: controller.signal,
    onProgress: (ev) => abortedProgress.push(ev),
    getPageInfo: async (tab) => {
      started++;
      if (started === 2) controller.abort();
      return { metaViewRows: [["description", `Only ${tab.getAttribute("label")}`]] };
    },
    fetchPlacesMeta: async () => null,
  });

  assert.equal(started, 2);
  assert.equal(abortedResults[0], "Only Page 0");
  assert.equal(abortedResults[1], "Only Page 1");
  assert.equal(abortedResults[2], "");
  assert.equal(abortedResults[7], "");
  assert.equal(abortedProgress.length, 2);
});

test("selectHostnameRepresentatives prefers a loaded tab over a pending tab for the same hostname", () => {
  const pendingA = makeInfo(makePendingTab({ url: "https://github.com/org/repo1", title: "Pending 1" }), {
    hostname: "github.com",
  });
  const loadedA = makeInfo(makeLoadedTab({ url: "https://github.com/org/repo2", title: "Loaded 2" }), {
    hostname: "github.com",
  });
  const pendingB = makeInfo(makePendingTab({ url: "https://example.org/a", title: "Pending Only" }), {
    hostname: "example.org",
  });
  const hostless = { url: "about:blank", title: "New Tab", hostname: "", _tab: null };

  const reps = selectHostnameRepresentatives([pendingA, hostless, loadedA, pendingB]);
  assert.equal(reps.length, 2);
  assert.equal(reps[0], loadedA);
  assert.equal(reps[1], pendingB);
});

test("deduplicatePreferLoaded upgrades pending duplicate to loaded sibling and preserves index mapping", () => {
  const pendingDup = makeInfo(makePendingTab({ url: "https://example.com/same", title: "Same" }));
  const loadedDup = makeInfo(makeLoadedTab({ url: "https://example.com/same", title: "Same" }));
  const other = makeInfo(makePendingTab({ url: "https://other.example/one", title: "One" }));

  const { deduped, origToDeduped } = deduplicatePreferLoaded(
    [pendingDup, other, loadedDup],
    (t) => `${t.hostname}\x00${t.title}`,
  );
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0], loadedDup);
  assert.equal(deduped[1], other);
  assert.deepEqual(origToDeduped, [0, 1, 0]);

  const wrapped = deduplicatePreferLoaded(
    [{ group: "G1", tab: pendingDup }, { group: "G2", tab: loadedDup }],
    (job) => job.tab.url,
    (job) => job.tab,
  );
  assert.equal(wrapped.deduped.length, 1);
  assert.equal(wrapped.deduped[0].tab, loadedDup);
});

test("aborted runContext.signal short-circuits ai.mjs and ollama.mjs before ML or HTTP calls", async () => {
  const prevWindow = globalThis.window;
  const prevServices = globalThis.Services;
  const prevFetch = globalThis.fetch;
  const prevChromeUtils = globalThis.ChromeUtils;

  globalThis.window = { gZenWorkspaces: {} };
  globalThis.Services = {
    prefs: {
      getBoolPref: () => false,
      getStringPref: () => "",
      getIntPref: () => 0,
    },
  };
  let fetchCalled = false;
  let chromeImportCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    throw new Error("Should not call fetch when signal is already aborted");
  };
  globalThis.ChromeUtils = {
    importESModule: () => {
      chromeImportCalled = true;
      throw new Error("Should not load ML engine when signal is already aborted");
    },
  };

  try {
    const { runPass2Fresh } = await import("../modules/ai.mjs");
    const {
      runPass2Ollama,
      runPass2OllamaFresh,
      unifiedClassifyOllama,
      proposeTitleTermPatches,
    } = await import("../modules/ollama.mjs");

    const controller = new AbortController();
    controller.abort();
    const runContext = { signal: controller.signal };
    const tabs = [makeInfo(makeLoadedTab({ url: "https://example.com/a", title: "Alpha" }))];
    const rules = [{ name: "Dev", domains: ["github.com"] }];

    const freshLocal = await runPass2Fresh(tabs, runContext);
    assert.equal(freshLocal.aborted, true);
    assert.deepEqual(freshLocal.newGroups, []);

    const ollamaPass = await runPass2Ollama(tabs, rules, runContext);
    assert.equal(ollamaPass.aborted, true);

    const ollamaUnified = await unifiedClassifyOllama(tabs, rules, "http://localhost:11434", "qwen2.5:1.5b", runContext);
    assert.equal(ollamaUnified.aborted, true);

    const ollamaFresh = await runPass2OllamaFresh(tabs, runContext);
    assert.equal(ollamaFresh.aborted, true);

    const patches = await proposeTitleTermPatches(
      { newGroups: [{ name: "Reading", tabs }] },
      rules,
      "http://localhost:11434",
      "qwen2.5:1.5b",
      "review-save-complex", // dupe:allow exercises complex metadata path; mode enum lives in PR-1-owned rules.mjs
      runContext,
    );
    assert.deepEqual(patches, []);

    assert.equal(fetchCalled, false);
    assert.equal(chromeImportCalled, false);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevServices === undefined) delete globalThis.Services;
    else globalThis.Services = prevServices;
    if (prevFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = prevFetch;
    if (prevChromeUtils === undefined) delete globalThis.ChromeUtils;
    else globalThis.ChromeUtils = prevChromeUtils;
  }
});

test("Built-in Fresh Rebuild preserves vetted memberships when title and intent collide", async (t) => {
  const { runPass2Fresh, resetEnginesForTests, PROGRESS_PHASE } = await import("../modules/ai.mjs");
  const hostFor = (id) => `${id}.group.test`;
  // The two pair centroids have cosine .29, while pairwise cosines are
  // .2117. A centroid-only collision merge would undo direct-link vetting.
  const center = Math.sqrt(0.73);
  const spread = Math.sqrt(0.27);
  const shared = center * 0.29;
  const distinct = center * Math.sqrt(1 - 0.29 ** 2);
  const vectors = new Map([
    [hostFor("a"), [center, spread, 0, 0]],
    [hostFor("b"), [center, -spread, 0, 0]],
    [hostFor("c"), [shared, 0, distinct, spread]],
    [hostFor("d"), [shared, 0, distinct, -spread]],
    [hostFor("solo"), [-1, 0, 0, 0]],
  ]);
  const embeddingInputs = [];
  const previousServices = globalThis.Services;
  const previousChromeUtils = globalThis.ChromeUtils;
  globalThis.Services = { prefs: { getBoolPref: () => true } };
  globalThis.ChromeUtils = {
    importESModule: (uri) => String(uri).includes("EngineProcess") ? {
      createEngine: async () => ({
        run: async ({ args }) => {
          const [text] = args[0];
          const host = text.match(/\(([^)]+)\)/)[1];
          embeddingInputs.push(host);
          return [vectors.get(host)];
        },
      }),
    } : {},
  };
  t.after(() => {
    globalThis.Services = previousServices;
    globalThis.ChromeUtils = previousChromeUtils;
    resetEnginesForTests();
  });

  const tabs = [...vectors.keys()].map((hostname) => makeInfo(makeLoadedTab({
    url: `https://${hostname}/article`,
    title: hostname === hostFor("solo") ? "Garden advice" : "Solar Power",
    metaViewRows: hostname === hostFor("solo") ? [] : [["og:type", "article"]],
  })));
  const duplicate = makeInfo(makePendingTab({ url: tabs[4].url, title: "Garden advice" }));
  const hostless = { url: "about:blank", title: "New Tab", hostname: "" };
  tabs.push(duplicate, hostless);

  const result = await runPass2Fresh(tabs);
  assert.deepEqual(embeddingInputs, [...vectors.keys()]);
  assert.deepEqual(result.assignedToExisting, []);
  assert.deepEqual(result.skipped, [hostless]);
  assert.deepEqual(result.newGroups.map((group) => group.tabs), [
    tabs.slice(0, 2), [tabs[4], duplicate], tabs.slice(2, 4),
  ]);
  const names = result.newGroups.map((group) => group.name);
  assert.equal(names[0], "Solar Power Reading");
  assert.equal(names[1], "Group");
  assert.match(names[2], /^Solar Power Reading \(.*\)$/);

  const shoppingTab = makeInfo(makeLoadedTab({
    url: tabs[1].url,
    title: "Solar Power",
    metaViewRows: [["og:type", "product"]],
  }));
  for (const tied of [[tabs[0], shoppingTab], [shoppingTab, tabs[0]]]) {
    const tiedResult = await runPass2Fresh(tied);
    assert.deepEqual(tiedResult.newGroups.map((group) => group.name), ["Solar Power"]);
  }

  const controller = new AbortController();
  const aborted = await runPass2Fresh(tabs, {
    signal: controller.signal,
    onProgress: ({ phase, completed, total }) => {
      if (phase === PROGRESS_PHASE.EMBEDDING && completed === total) {
        setTimeout(() => controller.abort(), 0);
      }
    },
  });
  assert.deepEqual(aborted, { assignedToExisting: [], newGroups: [], skipped: [], aborted: true });
});
