import test from "node:test";
import assert from "node:assert/strict";
import {
  SNIPPET_MAX_CHARS,
  isTabLoaded,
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

test("Tier 1 falls back to tab.description when PageInfo has no description", async () => {
  const tab = makeLoadedTab({
    description: "From Firefox ContentMeta actor",
    metaViewRows: [["og:site_name", "Example Site"]],
  });

  const snippet = await extractTabSnippet(makeInfo(tab), {
    fetchPlacesMeta: async () => {
      throw new Error("Places should not be queried when tab.description is present");
    },
  });

  assert.equal(snippet, "[site: Example Site] From Firefox ContentMeta actor");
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

test("Tier 2 pending and discarded tabs never call getActor and read PlacesUtils.history.fetch", async () => {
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
    const discardedTab = makePendingTab({
      url: "https://shop.example/item",
      pending: false,
      discarded: true,
      onGetActor: () => { actorCalled = true; },
    });

    assert.equal(isTabLoaded(pendingTab), false);
    assert.equal(isTabLoaded(discardedTab), false);

    const s1 = await extractTabSnippet(makeInfo(pendingTab));
    const s2 = await extractTabSnippet(makeInfo(discardedTab));

    assert.equal(actorCalled, false);
    assert.equal(s1, "[site: History Site] Stored history description");
    assert.equal(s2, "[site: History Site] Stored history description");
    assert.deepEqual(fetchedCalls, [
      { url: "https://news.example/story", opts: { includeMeta: true } },
      { url: "https://shop.example/item", opts: { includeMeta: true } },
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
