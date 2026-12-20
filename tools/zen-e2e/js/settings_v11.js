const [modID, step] = arguments;
const key = "__zaoV11SettingsState";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Four sample rules with colors and gradients, matching the prototype's Group Rules table.
const SEED_RULES = [
  { name: "Dev", color: "blue", color2: "cyan", color3: "purple", domains: ["github.com", "developer.mozilla.org"], titleTerms: ["PR #", "diff"] },
  { name: "Media", color: "purple", color2: "pink", domains: ["youtube.com", "twitch.tv"], titleTerms: [] },
  { name: "Docs", color: "green", color2: "cyan", domains: ["docs.rs", "pkg.go.dev"], titleTerms: ["Reference"] },
  { name: "Shopping", color: "orange", domains: ["amazon.com"], titleTerms: ["Order", "Cart"] },
];

return (async () => {
  const { CONFIG } = await import("chrome://sine/content/" + modID + "/modules/config.mjs");
  const win = Services.wm.getMostRecentWindow("navigator:browser");

  // Opens the real Sine settings page (about:preferences, Sine mods pane) and the
  // Zen Tab Wand configure dialog, so Zen's and Sine's own CSS applies to our UI.
  const openDialog = async (tab) => {
    const doc = tab.linkedBrowser.contentDocument;
    doc.querySelector("#sineModsList .sineItemConfigureButton").click();
    for (let i = 0; i < 100; i++) {
      const dialog = doc.querySelector("#sineModsList dialog[open].zao-our-dialog");
      if (dialog && dialog.dataset.zaoTabsMounted === "true") return dialog;
      await sleep(50);
    }
    throw new Error("settings dialog never mounted");
  };

  const ensureState = async () => {
    if (window[key]?.dialog?.isConnected) return window[key];
    Services.prefs.setStringPref(CONFIG.RULES_PREF, JSON.stringify(SEED_RULES));
    Services.prefs.setStringPref(CONFIG.GRADIENT_STYLE_PREF, "left-right");
    Services.prefs.setStringPref(CONFIG.SKIP_DOMAINS_PREF, JSON.stringify(["mail.google.com", "*.internal.local"]));
    // Pre-acknowledge the one-shot Ollama resource warning so it cannot cover the panel.
    Services.prefs.setBoolPref(CONFIG.OLLAMA_ACKNOWLEDGED_PREF, true);
    const tab = win.gBrowser.addTab("about:preferences", {
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    });
    win.gBrowser.selectedTab = tab;
    for (let i = 0; i < 100 && !tab.linkedBrowser.contentDocument?.querySelector("#sineInstalledGroup"); i++) {
      await sleep(100);
    }
    const doc = tab.linkedBrowser.contentDocument;
    tab.linkedBrowser.contentWindow.gotoPref("paneSineMods");
    for (let i = 0; i < 100 && !doc.querySelector("#sineModsList .sineItemConfigureButton"); i++) {
      await sleep(100);
    }
    await sleep(1500);
    const dialog = await openDialog(tab);
    window[key] = { tab, doc, dialog };
    await sleep(300);
    return window[key];
  };

  const ctxState = await ensureState();
  const { tab, doc, dialog } = ctxState;
  const closeBtn = () => dialog.querySelector(".sineItemPreferenceDialogTopBar > button:not(.zao-support-btn)");
  const selectTab = (id) => dialog.querySelectorAll('[role="tab"]')[{ appearance: 0, rules: 1, ai: 2, data: 3 }[id] ?? 0]?.click();
  const dismissPopovers = () => dialog.querySelectorAll(".zao-color-popover").forEach((el) => el.remove());

  if (step === "cleanup") {
    try { dialog.close(); } catch {}
    try { win.gBrowser.removeTab(tab); } catch {}
    Services.prefs.clearUserPref(CONFIG.RULES_PREF);
    Services.prefs.clearUserPref(CONFIG.GRADIENT_STYLE_PREF);
    Services.prefs.clearUserPref(CONFIG.OLLAMA_ACKNOWLEDGED_PREF);
    Services.prefs.clearUserPref(CONFIG.SKIP_DOMAINS_PREF);
    delete window[key];
    return { ok: true };
  }

  if (step === "appearance") {
    selectTab("appearance");
    const tabBar = dialog.querySelector(".zao-tab-bar");
    const sw = dialog.querySelector(".zao-sw-input") || dialog.querySelector(".zao-sw-btn");
    const swTransform = sw ? getComputedStyle(sw).transform : "";
    const visibleOrphanSeps = [...dialog.querySelectorAll(".zen-settings-separator")]
      .filter((sep) => sep.getAttribute("data-label") !== "Group Rules" && !sep.classList.contains("zao-pref-hidden")).length;
    return {
      ok: true,
      tabCount: dialog.querySelectorAll('[role="tab"]').length,
      nestedButtonCount: countNestedButtons(dialog),
      visibleOrphanSeps,
      switchAligned: sw ? swTransform === "none" || swTransform === "" : true,
      closeButtonFocused: doc.activeElement === closeBtn(),
      hasRightTabSummary: Boolean(tabBar?.querySelector(".zao-tab-summary")),
    };
  }

  if (step === "popover") {
    dialog.querySelector(".zao-rules-editor .zao-swatch").click();
    await sleep(250);
    const pop = dialog.querySelector(".zao-color-popover");
    return {
      ok: true,
      hasPopoverStops: Boolean(pop && pop.querySelectorAll(".grad-stop-slot").length === 3),
      nestedButtonCount: pop ? countNestedButtons(pop) : 0,
    };
  }

  if (step === "rules") {
    dismissPopovers();
    selectTab("rules");
    return { ok: true, nestedButtonCount: countNestedButtons(dialog) };
  }

  if (step === "ai") {
    selectTab("ai");
    const offBtn = [...dialog.querySelectorAll(".zao-seg-btn")].find((b) => b.textContent.trim() === "Off");
    if (offBtn) offBtn.click();
    return {
      ok: true,
      aiEngineOffValue: Services.prefs.getStringPref(CONFIG.AI_ENGINE_PREF, ""),
      nestedButtonCount: countNestedButtons(dialog),
    };
  }

  if (step === "ai-ollama" || step === "ai-drawer") {
    selectTab("ai");
    const ollamaBtn = [...dialog.querySelectorAll(".zao-seg-btn")].find((b) => b.textContent.trim() === "Ollama");
    if (ollamaBtn && ollamaBtn.getAttribute("aria-pressed") !== "true") ollamaBtn.click();
    await sleep(200);
    const drawer = dialog.querySelector(".zao-ai-drawer");
    if (drawer) drawer.open = step === "ai-drawer";
    return {
      ok: true,
      intentCardCount: dialog.querySelectorAll(".zao-intent-card").length,
      radioDotCount: dialog.querySelectorAll(".zao-intent-card .zao-radio-dot").length,
      drawerOpen: Boolean(drawer?.open),
      nestedButtonCount: countNestedButtons(dialog),
    };
  }

  if (step === "data") {
    selectTab("data");
    const pill = dialog.querySelector(".zao-skip-editor .zao-pill") || dialog.querySelector(".zao-pill");
    const skipPillRadius = pill ? getComputedStyle(pill).borderTopLeftRadius : "";
    dialog.querySelector(".zao-remove-row")?.click();
    const hasRemoveConfirm = Boolean(dialog.querySelector(".zao-remove-confirm"));
    dialog.querySelector(".sineItemPreferenceDialogTopBar > h3").click();
    // Reopen idempotency: a close + configure cycle must keep exactly one tab bar.
    dialog.close();
    const reopened = await openDialog(tab);
    selectTab("data");
    await sleep(150);
    return {
      ok: true,
      skipPillRadius,
      hasRemoveConfirm,
      reopenIdempotent: reopened === dialog && dialog.querySelectorAll(".zao-tab-bar").length === 1,
      nestedButtonCount: countNestedButtons(dialog),
    };
  }

  return { ok: false, error: "unknown step: " + step };
})();
