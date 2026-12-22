// Probe for the sort-batching scenario, run in the Zen chrome scope.
// Args: [modID, step, payload]. Steps: seed, tabs, click, cleanup.
const [modID, step, payload] = arguments;
const base = "chrome://sine/content/" + modID + "/modules/";
const WAND = ".pinned-tabs-container-separator #tab-wand-button";

// Sort-once intent for Ollama: transient new groups and transient existing behavior, so the plan
// applies without the preview modal. Title learning is off. The batch size pref is not touched:
// it is unset (default 50) unless the runner passed it through --pref. Warmup is off so the
// user's Ollama is not asked to keep the model loaded for 30 minutes.
const seedPrefs = (CONFIG, p) => {
  p.setStringPref(CONFIG.AI_ENGINE_PREF, "ollama");
  p.setStringPref(CONFIG.AI_OLLAMA_HOST_PREF, payload.ollamaURL);
  p.setStringPref(CONFIG.AI_OLLAMA_MODEL_PREF, payload.model);
  p.setBoolPref(CONFIG.AI_OLLAMA_WARMUP_PREF, false);
  p.setBoolPref(CONFIG.OLLAMA_ACKNOWLEDGED_PREF, true);
  p.setStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, "transient");
  p.setStringPref(CONFIG.AI_EXISTING_BEHAVIOR_PREF, "transient");
  p.setStringPref(CONFIG.AI_TITLE_LEARNING_PREF, "off");
  p.setStringPref(CONFIG.RULES_PREF, JSON.stringify([{ name: "Bookmarked", color: "blue", domains: ["rule-never-matches.invalid"] }]));
  p.clearUserPref(CONFIG.SKIP_DOMAINS_PREF);
};

// Widen the sidebar so full tab titles are readable in the screenshots (Zen caps it at 300px by default).
const widenSidebar = () => {
  Services.prefs.setIntPref("zen.view.sidebar-expanded.max-width", 520);
  const toolbox = document.getElementById("navigator-toolbox");
  toolbox.style.maxWidth = "520px";
  toolbox.style.width = "420px";
};

const run = async () => {
  const { CONFIG } = await import(base + "config.mjs");
  const { getEligibleTabs } = await import(base + "tabs.mjs");
  const p = Services.prefs;

  if (step === "seed") {
    const stale = [...gBrowser.tabs];
    seedPrefs(CONFIG, p);
    widenSidebar();
    const principal = Services.scriptSecurityManager.getSystemPrincipal();
    for (const url of payload.urls) gBrowser.addTab(url, { triggeringPrincipal: principal });
    for (const tab of stale) gBrowser.removeTab(tab, { animate: false });
    return { ok: true };
  }

  if (step === "tabs") {
    const toolbox = document.querySelector("#navigator-toolbox").getBoundingClientRect();
    const dpr = window.devicePixelRatio;
    const btn = document.querySelector(WAND);
    const groups = [...document.querySelectorAll("tab-group:not([split-view-group])")];
    return {
      ok: true,
      progressState: btn?.getAttribute("data-zao-progress-state") || "", // dupe:allow attribute owned by modules/browser-ui.mjs, read-only here
      tabs: getEligibleTabs().tabs.map((t) => ({ title: t.title, host: t.hostname, group: t.currentGroup || "" })),
      groups: groups.map((g) => g.getAttribute("label") || g.label || ""),
      sidebar: { x: toolbox.left * dpr, y: toolbox.top * dpr, w: toolbox.width * dpr, h: toolbox.height * dpr },
    };
  }

  if (step === "click") {
    const btn = document.querySelector(WAND);
    if (!btn) return { ok: false, error: "wand button not found" };
    btn.click();
    return { ok: true };
  }

  if (step === "cleanup") {
    for (const key of ["AI_ENGINE_PREF", "AI_OLLAMA_HOST_PREF", "AI_OLLAMA_MODEL_PREF", "AI_OLLAMA_WARMUP_PREF",
      "OLLAMA_ACKNOWLEDGED_PREF", "AI_NEW_GROUP_BEHAVIOR_PREF", "AI_EXISTING_BEHAVIOR_PREF", "AI_TITLE_LEARNING_PREF", "RULES_PREF"]) {
      p.clearUserPref(CONFIG[key]);
    }
    p.clearUserPref("zen.view.sidebar-expanded.max-width");
    return { ok: true };
  }
  return { ok: false, error: "unknown step: " + step };
};

return run().catch((e) => ({ ok: false, error: String((e && e.stack) || e) }));
