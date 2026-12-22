const [modID, step] = arguments;
const DENSE = typeof step === "string" && step.startsWith("dense");
const key = "__zaoV11SettingsState";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settle = () => sleep(150);
const CHECKED = "aria-checked";
const ARROW_RIGHT = "ArrowRight";
const REVEALED_GRIP_OPACITY = 0.65;

// Four sample rules with colors and gradients, matching the prototype v5b rules (Media has 3 stops).
const SEED_RULES = [
  { name: "Dev", color: "#7aa2f7", color2: "#7dcfff", domains: ["github.com", "developer.mozilla.org"], titleTerms: ["PR #", "diff"], icon: "🛠️" },
  { name: "Media", color: "#f7768e", color2: "#bb9af7", color3: "#7aa2f7", domains: ["youtube.com", "twitch.tv"], titleTerms: [] },
  { name: "Docs", color: "#67d391", color2: "#7dcfff", domains: ["docs.rs", "pkg.go.dev"], titleTerms: ["Reference"] },
  { name: "Shopping", color: "#e0af68", color2: "#ff9e64", domains: ["amazon.com"], titleTerms: ["Order", "Cart"], icon: "🛍️" },
];

const DENSE_DOMAINS = [
  "archive", "catalog", "community", "dashboard", "engineering", "handbook",
  "inventory", "knowledge", "library", "maintenance", "newsletter", "operations",
  "playground", "reference", "releases", "resources", "support", "workshop",
].map((label) => `${label}.example`);

// Three tiny custom icons so the Custom Icons row and backup summary read like prototype v5b.
const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const SEED_ICONS = ["folder-dev", "bolt-quick", "star-saved"].map((name) => ({ id: `custom:${name}`, name, dataUrl: PIXEL }));

// Capture the radio at the window’s device scale and estimate each shape’s center
// from its contrast with the corner background. Split samples at the clear gap.
async function measureRadioPaint(radio, browser) {
  const rect = radio.getBoundingClientRect();
  const base = browser.getBoundingClientRect();
  const dpr = window.devicePixelRatio;
  const x = Math.floor((base.left + rect.left) * dpr);
  const y = Math.floor((base.top + rect.top) * dpr);
  const width = Math.ceil((base.left + rect.right) * dpr) - x;
  const height = Math.ceil((base.top + rect.bottom) * dpr) - y;
  const origin = [(base.left + rect.left + rect.width / 2) * dpr - x,
    (base.top + rect.top + rect.height / 2) * dpr - y];
  const area = new DOMRect(x / dpr, y / dpr, width / dpr, height / dpr);
  const bitmap = await window.browsingContext.currentWindowGlobal.drawSnapshot(area, dpr, "white");
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
  canvas.drawImage(bitmap, 0, 0);
  bitmap.close();
  const pixels = canvas.getImageData(0, 0, canvas.canvas.width, canvas.canvas.height);
  const dot = { x: 0, y: 0, weight: 0 };
  const ring = { x: 0, y: 0, weight: 0 };
  for (let row = 0; row < pixels.height; row++) {
    for (let col = 0; col < pixels.width; col++) {
      const localX = (col + 0.5 - origin[0]) / dpr;
      const localY = (row + 0.5 - origin[1]) / dpr;
      const distance = Math.hypot(localX, localY);
      if (distance > 8.25) continue;
      const at = (row * pixels.width + col) * 4;
      const weight = Math.hypot(pixels.data[at] - pixels.data[0],
        pixels.data[at + 1] - pixels.data[1], pixels.data[at + 2] - pixels.data[2]);
      const region = distance < 5 ? dot : ring;
      region.x += localX * weight;
      region.y += localY * weight;
      region.weight += weight;
    }
  }
  const centroid = (part) => part.weight > 0 ? [part.x / part.weight, part.y / part.weight] : null;
  const dotCenter = centroid(dot);
  const ringCenter = centroid(ring);
  return {
    dotCenter,
    ringCenter,
    dotWeight: dot.weight,
    ringWeight: ring.weight,
    offset: dotCenter && ringCenter && dotCenter.map((value, axis) => value - ringCenter[axis]),
  };
}

const run = async () => {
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
    Services.prefs.setStringPref(CONFIG.CUSTOM_ICONS_PREF, JSON.stringify(SEED_ICONS));
    Services.prefs.setStringPref(CONFIG.SKIP_DOMAINS_PREF, JSON.stringify(["mail.google.com", "*.internal.local"]));
    // Pre-acknowledge the one-shot Ollama resource warning so it cannot cover the panel.
    Services.prefs.setBoolPref(CONFIG.OLLAMA_ACKNOWLEDGED_PREF, true);
    // Prototype v5b demos Ollama with "Titles only" learning; the shipped default is "off".
    Services.prefs.setStringPref(CONFIG.AI_TITLE_LEARNING_PREF, "review-save-simple");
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
    await sleep(550);
    return window[key];
  };

  const ctxState = await ensureState();
  const { tab, doc, dialog } = ctxState;
  const view = doc.defaultView;
  const closeBtn = () => dialog.querySelector(".sineItemPreferenceDialogTopBar > button:not(.zao-support-btn)");
  const press = (target, key) => target.dispatchEvent(new view.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  const selectTab = (id) => dialog.querySelectorAll('[role="tab"]')[{ appearance: 0, rules: 1, ai: 2, data: 3 }[id] ?? 0]?.click();
  // Check wraparound and End with a real focus target. Leave Data selected
  // so callers can check the exposed panel before restoring their capture state.
  const exerciseTabKeyboard = () => {
    const tabs = [...dialog.querySelectorAll('[role="tab"]')];
    const first = tabs[0];
    const last = tabs.at(-1);
    last.focus();
    press(last, ARROW_RIGHT);
    const wraps = doc.activeElement === first && first.getAttribute("aria-selected") === "true";
    press(first, "End");
    const panel = doc.getElementById(last.getAttribute("aria-controls"));
    const selectsLast = doc.activeElement === last && last.tabIndex === 0 &&
      last.getAttribute("aria-selected") === "true" && panel &&
      !panel.hidden && panel.getAttribute("aria-labelledby") === last.id;
    return wraps && selectsLast ? { tab: last, panel } : null;
  };

  // Flush styles and wait for the grip's reveal transition before reading the
  // actual selector states. An idle grip has no animations to wait for.
  const gripState = async (grip) => {
    const row = grip.closest(".zao-row");
    const computed = view.getComputedStyle(grip);
    await Promise.allSettled(grip.getAnimations().map((animation) => animation.finished));
    return {
      opacity: Number(computed.opacity),
      cursor: computed.cursor,
      rowHover: row.matches(":hover"),
      rowFocus: row.matches(":focus-within"),
      gripHover: grip.matches(":hover"),
    };
  };

  if (step === "cleanup") {
    try { dialog.close(); } catch {}
    try { win.gBrowser.removeTab(tab); } catch {}
    Services.prefs.clearUserPref(CONFIG.RULES_PREF);
    Services.prefs.clearUserPref(CONFIG.GRADIENT_STYLE_PREF);
    Services.prefs.clearUserPref(CONFIG.CUSTOM_ICONS_PREF);
    Services.prefs.clearUserPref(CONFIG.OLLAMA_ACKNOWLEDGED_PREF);
    Services.prefs.clearUserPref(CONFIG.AI_TITLE_LEARNING_PREF);
    Services.prefs.clearUserPref(CONFIG.AI_ENGINE_PREF);
    Services.prefs.clearUserPref(CONFIG.AI_OLLAMA_CUSTOM_ACTIVE_PREF);
    Services.prefs.clearUserPref(CONFIG.AI_OLLAMA_CUSTOM_THINKING_PREF);
    Services.prefs.clearUserPref(CONFIG.AI_OLLAMA_CUSTOM_GROUP_NAMES_PREF);
    Services.prefs.clearUserPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF);
    Services.prefs.clearUserPref(CONFIG.AI_EXISTING_BEHAVIOR_PREF);
    Services.prefs.clearUserPref(CONFIG.SKIP_DOMAINS_PREF);
    delete window[key];
    return { ok: true };
  }

  if (step === "appearance" || DENSE) {
    if (DENSE) {
      press(doc.activeElement, "Escape");
      const rules = [{ ...SEED_RULES[0], domains: DENSE_DOMAINS }, ...SEED_RULES.slice(1)];
      Services.prefs.setStringPref(CONFIG.RULES_PREF, JSON.stringify(rules));
      closeBtn().focus({ preventScroll: true });
      dialog.scrollTop = 0;
    }
    const tabBar = dialog.querySelector(".zao-tab-bar");
    const compactChecks = {};
    if (step === "dense-compact") {
      for (const kind of ["domain", "title"]) {
        // Escape rerenders the rules, so look up the cell and its controls anew.
        const selector = `.zao-${kind}-add`;
        const cell = dialog.querySelector(".zao-domains");
        cell.querySelector(selector).click();
        const input = cell.querySelector(".zao-pill-input");
        const fits = input && doc.activeElement === input &&
          horizontalFit(cell) && inside(input.getBoundingClientRect(), cell.getBoundingClientRect());
        if (input) press(input, "Escape");
        const restored = dialog.querySelector(".zao-domains");
        compactChecks[`compact_${kind}_editor_fits`] = Boolean(
          fits && !restored.querySelector(".zao-pill-input") && restored.querySelector(selector),
        );
      }
      const navigation = exerciseTabKeyboard();
      if (navigation) {
        const rect = navigation.tab.getBoundingClientRect();
        const viewport = { top: 0, left: 0, bottom: view.innerHeight, right: view.innerWidth };
        compactChecks.compact_data_tab_keyboard_and_fit = inside(rect, tabBar.getBoundingClientRect()) &&
          inside(rect, dialog.getBoundingClientRect()) && inside(rect, viewport) &&
          Math.abs(center(tabBar.getBoundingClientRect())[0] - center(navigation.panel.getBoundingClientRect())[0]) <= 0.5 &&
          horizontalFit(navigation.panel) &&
          Math.abs(navigation.panel.getBoundingClientRect().width - dialog.querySelector(".zao-rules-editor").getBoundingClientRect().width) <= 1;
      } else {
        compactChecks.compact_data_tab_keyboard_and_fit = false;
      }
      closeBtn().focus({ preventScroll: true });
      dialog.scrollTop = 0;
    }
    selectTab("appearance");
    const panel = dialog.querySelector('[role="tabpanel"]:not([hidden])');
    const switches = [...panel.querySelectorAll(".zao-sw-input, .zao-sw-btn")]
      .filter((sw) => sw.getBoundingClientRect().height > 0);
    const switchAligned = switches.length > 0 && switches.every((sw) => {
      const label = sw.closest(".zao-checkbox-right")?.querySelector(".sineItemPreferenceLabel");
      if (!label) return false;
      const ctl = sw.getBoundingClientRect();
      const text = label.getBoundingClientRect();
      return ctl.left >= text.right && Math.abs(center(ctl)[1] - center(text)[1]) <= 1 &&
        view.getComputedStyle(sw).transform === "none";
    });
    const visibleOrphanSeps = [...dialog.querySelectorAll(".zen-settings-separator")]
      .filter((sep) => sep.getAttribute("data-label") !== "Group Rules" && !sep.classList.contains("zao-pref-hidden")).length;
    return {
      ok: true,
      tabCount: dialog.querySelectorAll('[role="tab"]').length,
      nestedButtonCount: countNestedButtons(dialog),
      visibleOrphanSeps,
      switchAligned,
      closeButtonFocused: doc.activeElement === closeBtn(),
      hasRightTabSummary: Boolean(tabBar?.querySelector(".zao-tab-summary")),
      checks: {
        ...compactChecks,
        matches_header_has_no_rule_total: dialog.querySelector(".zao-header-matches")?.textContent === "Matches",
      },
    };
  }

  if (step === "popover") {
    const swatch = dialog.querySelectorAll(".zao-rules-editor .zao-swatch")[1];
    const minimalPref = CONFIG.MINIMAL_STYLE_PREF;
    const hadUserValue = Services.prefs.prefHasUserValue(minimalPref);
    const originalMinimal = Services.prefs.getBoolPref(minimalPref, false);
    let keepsSavedColor;
    try {
      Services.prefs.setBoolPref(minimalPref, false);
      const gradient = view.getComputedStyle(swatch).backgroundImage;
      Services.prefs.setBoolPref(minimalPref, true);
      keepsSavedColor = swatch.classList.contains("is-minimal") &&
        gradient !== "none" && view.getComputedStyle(swatch).backgroundImage === gradient;
    } finally {
      if (hadUserValue) Services.prefs.setBoolPref(minimalPref, originalMinimal);
      else Services.prefs.clearUserPref(minimalPref);
    }
    swatch.click();
    await sleep(250);
    const pop = dialog.querySelector(".zao-color-popover");
    return {
      ok: true,
      hasPopoverStops: Boolean(pop && pop.querySelectorAll(".grad-stop-slot").length === 3),
      checks: { minimal_rule_swatch_keeps_saved_gradient: keepsSavedColor },
      nestedButtonCount: pop ? countNestedButtons(pop) : 0,
    };
  }

  if (step === "rules") {
    press(doc.activeElement, "Escape");
    const swatch = dialog.querySelectorAll(".zao-rules-editor .zao-swatch")[1];
    const restoredFocus = doc.activeElement === swatch && !dialog.querySelector(".zao-color-popover");
    const firstSwatch = dialog.querySelector(".zao-rules-editor .zao-swatch");
    firstSwatch.click();
    const addStop = dialog.querySelector(".grad-add-stop");
    const plusCentered = centered(iconOffset(addStop));
    addStop.click();
    const slots = dialog.querySelectorAll(".grad-stop-slot");
    slots[2]?.querySelector(".grad-stop-remove").click();
    const stopEditing = plusCentered && slots.length === 3 &&
      dialog.querySelectorAll(".grad-stop-slot").length === 2;
    press(doc.activeElement, "Escape");
    selectTab("rules");
    dialog.scrollTop = 0;
    return {
      ok: true,
      checks: {
        popover_escape_restores_focus: restoredFocus,
        gradient_add_icon_centered_and_stop_editing: stopEditing,
      },
    };
  }

  if (step === "rules-compact") {
    selectTab("rules");
    const list = dialog.querySelector('[role="tabpanel"]:not([hidden]) .zao-ai-drawer');
    list.open = true;
    list.scrollIntoView({ block: "center", behavior: "instant" });
    const switches = [...list.querySelectorAll('[role="switch"], input[type="checkbox"]')];
    const listBox = list.getBoundingClientRect();
    return {
      ok: true,
      checks: {
        break_up_switch_defaults: switches.map((el) => String(el.getAttribute("aria-checked") ?? el.checked)).join() === "false,false,true",
        break_up_rows_fit_compact: list.scrollWidth <= list.clientWidth + 1 && switches.every((el) => {
          const bounds = el.getBoundingClientRect();
          return bounds.width > 0 && bounds.right <= listBox.right + 1;
        }),
      },
    };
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

  const brainstormStep = step === "ai-brainstorm" || step === "ai-brainstorm-compact";
  const customStep = step === "ai-custom" || step === "ai-custom-compact";
  if (brainstormStep || customStep || ["ai-ollama", "ai-drawer", "ai-auto-tidy"].includes(step)) {
    const { AI_INTENT_PRESETS, CUSTOM_THINKING } =
      await import("chrome://sine/content/" + modID + "/modules/ai-engine-fields.mjs");
    selectTab("ai");
    const ollamaBtn = [...dialog.querySelectorAll(".zao-seg-btn")].find((b) => b.textContent.trim() === "Ollama");
    if (ollamaBtn && ollamaBtn.getAttribute("aria-pressed") !== "true") ollamaBtn.click();
    const intent = (id) => dialog.querySelector(`[data-intent="${id}"]`);
    const selectedIntent = brainstormStep ? AI_INTENT_PRESETS.BRAINSTORM : customStep ? AI_INTENT_PRESETS.CUSTOM :
      step === "ai-auto-tidy" ? AI_INTENT_PRESETS.FRESH_REBUILD : AI_INTENT_PRESETS.REVIEW_LEARN;
    if (customStep) intent(AI_INTENT_PRESETS.REVIEW_LEARN).click();
    const selected = intent(selectedIntent);
    if (brainstormStep) {
      const previous = selected.previousElementSibling;
      previous.focus();
      press(previous, ARROW_RIGHT);
    } else {
      selected.click();
    }
    const drawer = dialog.querySelector("#zao-panel-ai .zao-ai-drawer");
    if (drawer) drawer.open = step === "ai-drawer";
    // Ollama batch size: shown in the Ollama drawer with default 50, accepts a custom value, hidden for Built-in AI.
    const batchChecks = {};
    if (step === "ai-drawer" && drawer) {
      const batchRow = dialog.querySelector("#" + CSS.escape(CONFIG.AI_OLLAMA_BATCH_SIZE_PREF.replace(/\./g, "-")));
      const batchInput = batchRow?.querySelector("input");
      const isShown = () => Boolean(batchRow) && !batchRow.classList.contains("zao-pref-hidden") && batchRow.getBoundingClientRect().height > 0;
      const segBtn = (label) => [...dialog.querySelectorAll(".zao-seg-btn")].find((b) => b.textContent.trim() === label);
      batchChecks.ollama_batch_field_visible_default_50 = isShown() && batchInput?.value === "50";
      if (batchInput) {
        batchInput.value = "25";
        batchInput.dispatchEvent(new view.Event("input", { bubbles: true }));
        batchInput.dispatchEvent(new view.Event("change", { bubbles: true }));
      }
      batchChecks.ollama_batch_field_accepts_custom_value =
        Services.prefs.getStringPref(CONFIG.AI_OLLAMA_BATCH_SIZE_PREF, "") === "25";
      Services.prefs.clearUserPref(CONFIG.AI_OLLAMA_BATCH_SIZE_PREF);
      const namesRow = dialog.querySelector("#" + CSS.escape(CONFIG.AI_OLLAMA_SHARED_NAMES_LIMIT_PREF.replace(/\./g, "-")));
      batchChecks.ollama_shared_names_field_visible_default_60 =
        Boolean(namesRow) && namesRow.getBoundingClientRect().height > 0 && namesRow.querySelector("input")?.value === "60";
      // Pre-acknowledge so switching engines does not open the modal warning, which would trap focus for later checks.
      Services.prefs.setBoolPref(CONFIG.LOCAL_ACKNOWLEDGED_PREF, true);
      segBtn("Built-in AI")?.click();
      batchChecks.ollama_batch_field_absent_from_local_drawer = !isShown();
      segBtn("Ollama")?.click();
      Services.prefs.clearUserPref(CONFIG.LOCAL_ACKNOWLEDGED_PREF);
    }
    dialog.scrollTop = 0;
    if (brainstormStep || customStep) selected.scrollIntoView({ block: "center", behavior: "instant" });
    const preview = dialog.querySelector('[aria-label="Preview before rearranging tabs"]');
    const customScope = dialog.querySelector('[aria-label="What AI organizes"]');
    const customChecks = {};
    if (customStep) {
      const cardBox = selected.getBoundingClientRect();
      const gridBox = selected.parentElement.getBoundingClientRect();
      const fraction = step === "ai-custom-compact" ? 1 : 0.6;
      customChecks.custom_scope_visible = customScope?.getBoundingClientRect().height > 0;
      customChecks.custom_card_centered_and_sized = centered([center(cardBox)[0] - center(gridBox)[0]]) &&
        Math.abs(cardBox.width - gridBox.width * fraction) <= 2;
      const thinkingButtons = () => [...dialog.querySelectorAll('[aria-label="Thinking"] button')];
      const setThinking = (value) => thinkingButtons().find((button) => button.dataset.value === value)?.click();
      const pressed = () => thinkingButtons()
        .find((button) => button.getAttribute("aria-pressed") === "true")?.dataset.value;
      const shown = () => Boolean(thinkingButtons()[0]?.getBoundingClientRect().height);
      customChecks.custom_thinking_offers_four_choices =
        thinkingButtons().map((button) => button.dataset.value).join(",") === Object.values(CUSTOM_THINKING).join(",");
      if (shown()) {
        setThinking(CUSTOM_THINKING.ENABLED);
        intent(AI_INTENT_PRESETS.REVIEW_LEARN).click();
        const hiddenUnderPreset = !shown();
        selected.click();
        customChecks.custom_thinking_is_scoped_and_persisted =
          hiddenUnderPreset && pressed() === CUSTOM_THINKING.ENABLED;
        setThinking(CUSTOM_THINKING.FINAL_PASS);
        customChecks.custom_can_select_final_pass = pressed() === CUSTOM_THINKING.FINAL_PASS;
        setThinking(CUSTOM_THINKING.RECONCILE);
        customChecks.custom_can_select_reconciliation = pressed() === CUSTOM_THINKING.RECONCILE;
        const group = thinkingButtons()[0].parentElement;
        const rowBox = group.parentElement.getBoundingClientRect();
        customChecks.custom_thinking_segments_fit = group.scrollWidth <= group.clientWidth + 1 &&
          thinkingButtons().every((button) => inside(button.getBoundingClientRect(), rowBox));
        const namesButtons = [...dialog.querySelectorAll('[aria-label="Group names"] button')];
        const namesPressed = () => namesButtons
          .find((button) => button.getAttribute("aria-pressed") === "true")?.dataset.value;
        // An earlier step leaves Shared saved; the observer repaints the default.
        Services.prefs.clearUserPref(CONFIG.AI_OLLAMA_CUSTOM_GROUP_NAMES_PREF);
        const defaultName = namesPressed();
        namesButtons.find((button) => button.dataset.value === "shared")?.click();
        const namesRow = namesButtons[0]?.parentElement.parentElement;
        customChecks.custom_group_names_default_then_shared =
          defaultName === "per-batch" && namesPressed() === "shared";
        customChecks.custom_group_names_segments_fit = Boolean(namesRow) &&
          namesRow.getBoundingClientRect().height > 0 &&
          namesButtons.every((button) => inside(button.getBoundingClientRect(), namesRow.getBoundingClientRect()));
        namesRow?.scrollIntoView({ block: "center", behavior: "instant" });
      }
    }
    return {
      ok: true,
      intentCardCount: dialog.querySelectorAll(".zao-intent-card").length,
      radioDotCount: dialog.querySelectorAll(".zao-intent-card .zao-radio-dot").length,
      drawerOpen: Boolean(drawer?.open),
      nestedButtonCount: countNestedButtons(dialog),
      checks: {
        expected_intent_selected: selected.getAttribute(CHECKED) === "true",
        ...batchChecks,
        ...customChecks,
        ...(brainstormStep && {
          brainstorm_focuses_via_arrow_key: doc.activeElement === selected,
          intent_icons_follow_titles: [...selected.parentElement.querySelectorAll(".zao-intent-card")]
            .every((card) => {
              const title = card.querySelector(".zao-intent-title");
              const icon = title.querySelector('svg[aria-hidden="true"]')?.getBoundingClientRect();
              const text = doc.createRange();
              text.selectNode(title.firstChild);
              const textBox = text.getBoundingClientRect();
              return icon?.width > 0 && icon.left >= textBox.right &&
                Math.abs(center(icon)[1] - center(textBox)[1]) <= 2;
            }),
          brainstorm_card_has_only_short_intro: selected.querySelector(".zao-intent-desc")?.textContent
            .endsWith("Takes a while.") && !selected.textContent.includes("plan"),
          brainstorm_wand_explains_plan_and_rule_consent: dialog.querySelector(".zao-wand-summary")
            ?.textContent.includes("shows a plan") &&
            dialog.querySelector(".zao-wand-summary")?.textContent.includes("Saving rules is optional"),
          brainstorm_shows_thinking_requirement: [...dialog.querySelectorAll(".zao-wand-note:not([hidden])")]
            .some((note) => note.textContent.includes("Thinking")),
        }),
        ...(step === "ai-auto-tidy" && {
          auto_tidy_preview_visible_and_enabled: preview?.getBoundingClientRect().height > 0 &&
            preview.getAttribute(CHECKED) === "true",
        }),
      },
    };
  }

  if (step === "ai-radio") {
    const chosen = dialog.querySelector('.zao-intent-card[aria-checked="true"]');
    const other = dialog.querySelector('.zao-intent-card[aria-checked="false"]');
    const ring = (card) => card.querySelector(".zao-radio-dot");
    chosen.scrollIntoView({ block: "center", behavior: "instant" });
    const initial = await measureRadioPaint(ring(chosen), tab.linkedBrowser);
    const unselected = await measureRadioPaint(ring(other), tab.linkedBrowser);
    other.click();
    await sleep(180);
    const switched = await measureRadioPaint(ring(other), tab.linkedBrowser);
    chosen.click();
    return {
      ok: true,
      radioPaint: { initial, switched, unselected },
      checks: {
        radio_rendered_concentric: [initial, switched].every((paint) =>
          paint.offset?.every((delta) => Math.abs(delta) <= 0.2)),
        unselected_radio_only_paints_ring: unselected.ringWeight > 0 && unselected.dotWeight === 0,
      },
    };
  }

  if (step === "data") {
    selectTab("data");
    const tabKeyboard = Boolean(exerciseTabKeyboard());

    const skip = dialog.querySelector(".zao-skip-editor");
    const skipInput = () => skip.querySelector(".zao-pill-input");
    const skipAdd = () => skip.querySelector(".zao-pill-add");
    const skipPref = () => JSON.parse(Services.prefs.getStringPref(CONFIG.SKIP_DOMAINS_PREF));
    const originalDomains = skipPref();
    const sampleDomain = "e2e.example";
    const startsHidden = !skipInput();
    skipAdd().click();
    const input = skipInput();
    const opensOnClick = input && doc.activeElement === input && !skipAdd() &&
      input.placeholder === "host.com or *.host.com";
    input.value = sampleDomain;
    press(input, "Enter");
    const added = [...skip.querySelectorAll(".zao-pill")].find((chip) => chip.firstElementChild.textContent === sampleDomain);
    const committed = Boolean(added && !skipInput() && skipPref().includes(sampleDomain));
    added?.querySelector(".zao-pill-remove").click();
    skipAdd().click();
    skipInput().value = sampleDomain;
    press(skipInput(), "Escape");
    const restored = Boolean(skipAdd() && !skipInput() && JSON.stringify(skipPref()) === JSON.stringify(originalDomains));

    // Reopen in a separate step and allow Sine's opening animation to clear.
    dialog.close();
    const reopened = await openDialog(tab);
    await sleep(450);
    selectTab("data");
    dialog.scrollTop = 0;
    const pill = dialog.querySelector(".zao-skip-editor .zao-pill");
    return {
      ok: true,
      skipPillRadius: pill ? view.getComputedStyle(pill).borderTopLeftRadius : "",
      reopenIdempotent: reopened === dialog && dialog.querySelectorAll(".zao-tab-bar").length === 1,
      nestedButtonCount: countNestedButtons(dialog),
      checks: {
        tab_keyboard_wrap_focus_and_panel: tabKeyboard,
        skip_click_opens_focused_input: startsHidden && Boolean(opensOnClick),
        skip_enter_adds_and_escape_cancels: committed && restored,
      },
    };
  }

  if (step === "grip-hover") {
    await settle();
    const hovered = await gripState(dialog.querySelector(".zao-row-grip"));
    return {
      ok: true,
      gripStates: { hovered },
      checks: {
        grip_reveals_on_row_hover: hovered.rowHover && !hovered.rowFocus && !hovered.gripHover &&
          hovered.opacity === REVEALED_GRIP_OPACITY,
      },
    };
  }

  if (step === "confirm") {
    const remove = dialog.querySelector(".zao-remove-row");
    remove.click();
    const confirm = dialog.querySelector(".zao-remove-confirm");
    const focused = confirm && doc.activeElement === confirm;
    dialog.scrollTop = 0;
    return { ok: true, checks: { confirm_visible_and_focused: Boolean(focused) } };
  }

  if (step === "scrolled") {
    const confirm = dialog.querySelector(".zao-remove-confirm");
    press(confirm, "Escape");
    const remove = dialog.querySelector(".zao-remove-row");
    const confirmRestored = doc.activeElement === remove && !dialog.querySelector(".zao-remove-confirm");

    const name = dialog.querySelector(".zao-group-name");
    const originalName = name.value;
    const sample = "A long café & 日本語 / ".repeat(10).trim();
    name.value = sample;
    name.dispatchEvent(new view.Event("input", { bubbles: true }));
    const savedRules = () => JSON.parse(Services.prefs.getStringPref(CONFIG.RULES_PREF));
    const groupNameSaved = savedRules()[0].name === sample;
    name.value = originalName;
    name.dispatchEvent(new view.Event("input", { bubbles: true }));

    const rows = [...dialog.querySelectorAll(".zao-row")];
    const grip = rows[0].querySelector(".zao-row-grip");
    closeBtn().focus({ preventScroll: true });
    name.scrollIntoView({ block: "center", behavior: "instant" });
    const idle = await gripState(grip);
    name.focus({ preventScroll: true });
    const focused = await gripState(grip);
    closeBtn().focus({ preventScroll: true });
    const target = rows[1].getBoundingClientRect();
    const dataTransfer = new view.DataTransfer();
    const drag = (element, type) => element.dispatchEvent(new view.DragEvent(type, {
      bubbles: true, cancelable: true, dataTransfer, clientY: Math.floor(target.bottom - 2),
    }));
    drag(grip, "dragstart"); // dupe:allow exercise the real browser drag event
    const dragged = await gripState(grip);
    drag(rows[1], "dragover");
    drag(rows[1], "drop");
    drag(grip, "dragend");
    const reordered = savedRules()[1].name === originalName;
    Services.prefs.setStringPref(CONFIG.RULES_PREF, JSON.stringify(SEED_RULES));

    selectTab("data");
    dialog.scrollTop = dialog.scrollHeight;
    await settle();
    const bar = dialog.querySelector(".sineItemPreferenceDialogTopBar").getBoundingClientRect();
    const box = dialog.getBoundingClientRect();
    const bottom = dialog.querySelector(".zao-backup-card").getBoundingClientRect();
    return {
      ok: true,
      gripStates: { idle, focused, dragged },
      scrollTop: dialog.scrollTop,
      topBarSticky: bar.top >= box.top - 1 && bar.top <= box.top + 3,
      checks: {
        confirm_escape_restores_focus: confirmRestored,
        group_name_unicode_and_reorder_persist: groupNameSaved && reordered,
        grip_reveals_on_focus_and_drag: idle.opacity === 0.35 && idle.cursor === "grab" &&
          focused.rowFocus && !focused.rowHover && focused.opacity === REVEALED_GRIP_OPACITY &&
          dragged.opacity === REVEALED_GRIP_OPACITY && dragged.cursor === "grabbing",
        settings_end_reachable: inside(bottom, box),
      },
    };
  }

  if (step === "edge-popover") {
    // Tab choices and drawers scroll smoothly; wait that out before measuring.
    const scrollDone = () => new Promise((done) => doc.defaultView.setTimeout(done, 800));
    dialog.scrollTop = 0;
    selectTab("ai");
    await scrollDone();
    const tabScrolled = dialog.scrollTop > 0;
    const drawer = dialog.querySelector("#zao-panel-ai .zao-ai-drawer");
    drawer.open = false;
    drawer.querySelector("summary").scrollIntoView({ block: "end", behavior: "instant" });
    await scrollDone();
    const beforeOpen = dialog.scrollTop;
    drawer.querySelector("summary").click();
    await scrollDone();
    const drawerScrolled = dialog.scrollTop > beforeOpen;
    selectTab("appearance");
    await scrollDone();
    const swatch = [...dialog.querySelectorAll(".zao-rules-editor .zao-swatch")].at(-1);
    swatch.scrollIntoView({ block: "end", behavior: "instant" });
    // Let the resize and scroll settle before the popover reads its anchor.
    await settle();
    swatch.click();
    const pop = dialog.querySelector(".zao-color-popover");
    return {
      ok: true,
      checks: {
        tab_choice_scrolls_down: tabScrolled,
        opened_drawer_scrolls_into_view: drawerScrolled,
        bottom_edge_popover_flips: Boolean(pop &&
          pop.getBoundingClientRect().bottom <= swatch.getBoundingClientRect().top),
      },
    };
  }

  return { ok: false, error: "unknown step: " + step };
};

// Attaches the dialog (plus any open popover) bounds in window-screenshot pixels so
// the runner can write a crop sidecar for side-by-side comparisons.
const withRect = (res) => {
  const state = window[key];
  if (!res.ok || !state?.dialog?.isConnected) return res;
  const { dialog, doc } = state;
  const view = doc.defaultView;
  const style = (el) => view.getComputedStyle(el);
  const box = (el) => el.getBoundingClientRect();
  const tabBar = dialog.querySelector(".zao-tab-bar");
  const selected = tabBar.querySelector('[aria-selected="true"]');
  const grip = dialog.querySelector(".zao-row-grip");
  const swatch = dialog.querySelector(".zao-rules-editor .zao-swatch");
  const icon = dialog.querySelector(".zao-icon-button");
  const emptyIcon = dialog.querySelector(".zao-icon-button:has(.zao-ic)");
  const emptyRow = emptyIcon.closest(".zao-row");
  const emptySwatch = emptyRow.querySelector(".zao-swatch");
  const emptyGrip = emptyRow.querySelector(".zao-row-grip");
  const emptyName = emptyRow.querySelector(".zao-group-name");
  const emptyIconY = center(box(emptyIcon))[1];
  const emptyRowOffsets = [emptyGrip, emptySwatch, emptyName].map((el) => emptyIconY - center(box(el))[1]);
  const confirm = dialog.querySelector(".zao-remove-confirm");
  const pop = dialog.querySelector(".zao-color-popover");
  const selectedStyle = style(selected);
  const [gripY, swatchY, iconY] = [grip, swatch, icon].map((el) => center(box(el))[1]);
  const removeOffsets = [...dialog.querySelectorAll(".zao-pill-remove, .zao-remove-row, .zao-pop-close, .grad-stop-remove")]
    .filter((el) => box(el).height > 0).map(iconOffset);
  const add = dialog.querySelector(".zao-add-row-btn");
  const addGlyph = add.querySelector("svg");
  const name = dialog.querySelector(".zao-group-name");
  const content = dialog.querySelector(".sineItemPreferenceDialogContent");
  const contentStyle = style(content);
  const contentInnerWidth = content.clientWidth -
    parseFloat(contentStyle.paddingLeft) - parseFloat(contentStyle.paddingRight);
  const panel = dialog.querySelector('[role="tabpanel"]:not([hidden])');
  const table = dialog.querySelector(".zao-rules-editor");
  const matchRows = [...dialog.querySelectorAll(".zao-domains")];
  const card = panel.querySelector(".zao-glist > :first-child");
  const viewport = { top: 0, left: 0, bottom: view.innerHeight, right: view.innerWidth };
  const track = style(tabBar);
  const divider = dialog.querySelector(".zao-rules-divider");
  const centerOffset = (el) => center(box(el))[0] - center(box(table))[0];
  const rows = [...table.querySelectorAll(".zao-header, .zao-row")];
  // Canonical widths live in userChrome.css custom properties; COMPACT_MAX_WIDTH mirrors its @media (max-width: 560px).
  const column = parseFloat(style(dialog).getPropertyValue("--zao-settings-column"));
  const dialogMax = parseFloat(style(dialog).getPropertyValue("--zao-settings-dialog-max"));
  const COMPACT_MAX_WIDTH = 560;
  const columnWidths = (row) => style(row).gridTemplateColumns.split(" ").map(parseFloat);
  const matchLines = matchRows.map((cell) => new Set([...cell.querySelectorAll(".zao-pill")]
    .map((chip) => box(chip).top)).size);
  const radioCards = [...panel.querySelectorAll('.zao-intent-card[role="radio"]')].filter((card) => box(card).height > 0);
  const expectedRadioCount = panel.querySelector('[data-intent="brainstorm"]:not([hidden])') ? 5 : 4;
  const radios = radioCards.map((card) => {
    const ring = card.querySelector(".zao-radio-dot");
    const title = card.querySelector(".zao-intent-title");
    const rect = box(ring);
    const ringStyle = style(ring);
    const gradient = ringStyle.backgroundImage;
    const radii = [...gradient.matchAll(/([\d.]+)px/g)].map((match) => Number(match[1]));
    return {
      intent: card.dataset.intent,
      selected: card.getAttribute(CHECKED) === "true",
      labelOffset: center(rect)[1] - (box(title).top + parseFloat(style(title).lineHeight) / 2),
      ringWidth: rect.width,
      ringHeight: rect.height,
      circular: /^radial-gradient\(circle(?:,| at center,)/.test(gradient),
      ringRadii: radii.slice(-3, -1),
      dotDiameters: radii.slice(0, 2).map((radius) => radius * 2),
      dotColor: ringStyle.getPropertyValue("--zao-radio-center").trim(),
    };
  });
  const base = state.tab.linkedBrowser.getBoundingClientRect();
  const boxes = [state.dialog, ...state.dialog.querySelectorAll(".zao-color-popover, .zao-emoji-popover")]
    .map((el) => el.getBoundingClientRect());
  const x = Math.min(...boxes.map((b) => b.left));
  const y = Math.min(...boxes.map((b) => b.top));
  const dpr = window.devicePixelRatio;
  const shotBox = (element) => {
    const rect = box(element);
    return { x: (base.left + rect.left) * dpr, y: (base.top + rect.top) * dpr, w: rect.width * dpr, h: rect.height * dpr };
  };
  return {
    ...res,
    rect: {
      x: (base.left + x) * dpr,
      y: (base.top + y) * dpr,
      w: (Math.max(...boxes.map((b) => b.right)) - x) * dpr,
      h: (Math.max(...boxes.map((b) => b.bottom)) - y) * dpr,
      view: viewMetrics(view, dialog),
      geometry: {
        dialogRadius: style(dialog).borderTopLeftRadius,
        dialogScrollRange: dialog.scrollHeight - dialog.clientHeight,
        tabTrack: [box(tabBar).width, box(tabBar).height, track.paddingTop, track.borderTopLeftRadius],
        selectedTab: [box(selected).height, selectedStyle.borderTopLeftRadius, selectedStyle.backgroundColor],
        table: shotBox(table),
        matchRows: matchLines,
        ...(DENSE && { responsive: {
          dialogWidth: box(dialog).width,
          tableWidth: box(table).width,
          panelWidth: box(panel).width,
          dividerWidth: box(divider).width,
          panelCenterOffset: centerOffset(panel),
          dividerCenterOffset: centerOffset(divider),
          dialogCenterOffset: centerOffset(dialog),
          tabCenterOffset: centerOffset(tabBar),
          columns: rows.map(columnWidths),
          rowHeights: rows.slice(1).map((row) => box(row).height),
          chipCounts: matchRows.map((cell) => cell.querySelectorAll(".zao-pill").length),
          pageOverflow: doc.documentElement.scrollWidth - doc.documentElement.clientWidth,
          overflowing: [dialog, content, panel, tabBar, ...matchRows, ...rows]
            .filter((el) => !horizontalFit(el)).map((el) => `${el.className}:${el.scrollWidth}/${el.clientWidth}`),
        } }),
        groupNameRadius: style(name).borderTopLeftRadius,
        firstCardRadius: card && style(card).borderTopLeftRadius,
        swatchRadius: style(swatch).borderTopLeftRadius,
        removeOffsets,
        gripOffset: iconOffset(grip),
        emptyIconOffset: iconOffset(emptyIcon),
        emptyRowOffsets,
        ...(res.gripStates && { gripStates: res.gripStates }),
        popoverRadius: pop && style(pop).borderTopLeftRadius,
        confirmRadius: confirm && style(confirm).borderTopLeftRadius,
        ...(radios.length && { radios, radioGrid: shotBox(panel.querySelector(".zao-intent-grid")) }),
        ...(res.radioPaint && { radioPaint: res.radioPaint }),
      },
      checks: {
        ...res.checks,
        dialog_in_viewport: inside(box(dialog), viewport),
        settings_tab_bar_centered: Math.abs(centerOffset(tabBar) - centerOffset(panel)) <= 0.5,
        no_horizontal_overflow: [dialog, content, panel, tabBar, ...matchRows].every(horizontalFit),
        ...(DENSE && {
          dense_fixture_visible: matchRows[0].querySelectorAll(".zao-pill").length === DENSE_DOMAINS.length + 2,
          desktop_width_is_responsive: Math.abs(box(dialog).width - Math.min(dialogMax, view.innerWidth * 0.94)) <= 1,
          dense_table_fills_content: Math.abs(box(table).width - contentInnerWidth) <= 1,
          dense_chips_wrap_less_at_cap: view.innerWidth * 0.94 < dialogMax || matchLines[0] <= 8,
          lower_settings_keep_width: Math.abs(box(panel).width - Math.min(column, contentInnerWidth)) <= 1 &&
            Math.abs(box(divider).width - box(panel).width) <= 1,
          lower_settings_are_centered: Math.abs(centerOffset(panel)) <= 0.5 && Math.abs(centerOffset(divider)) <= 0.5 &&
            Math.abs(centerOffset(tabBar)) <= 0.5,
          fixed_columns_fit: rows.every((row) => {
            const [grip, icon, name, matches, remove] = columnWidths(row);
            const nameOk = view.innerWidth > COMPACT_MAX_WIDTH ? name === 180 : name >= 96;
            return grip === 20 && icon === 52 && nameOk && remove === 28 && matches > 0;
          }),
          dense_table_not_clipped: [doc.documentElement, table, ...rows].every(horizontalFit) &&
            rows.every((row) => [...row.children].every((cell) =>
              box(cell).left >= box(table).left && box(cell).right <= box(table).right)),
        }),
        tab_track_and_pill: track.paddingTop === "3px" && track.borderTopLeftRadius === "999px" &&
          Math.abs(box(tabBar).height - 36) <= 1 && box(selected).height === 30 &&
          selectedStyle.borderTopLeftRadius === "999px",
        remove_icons_centered: removeOffsets.length > 0 && removeOffsets.every(centered),
        add_group_icon_centered: Boolean(addGlyph && Math.abs(center(box(addGlyph))[1] - center(box(add))[1]) <= 0.5),
        group_grip_and_emoji_aligned: style(grip).cursor === "grab" &&
          grip.querySelectorAll("circle").length === 6 && centered(iconOffset(grip)) &&
          centered(iconOffset(emptyIcon)) && grip.draggable &&
          Math.abs(gripY - swatchY) <= 0.5 && Math.abs(iconY - swatchY) <= 0.5 &&
          box(swatch).right < box(icon).left && box(icon).right < box(name).left &&
          centered(emptyRowOffsets) && centered(iconOffset(emptyGrip)) &&
          box(emptySwatch).right < box(emptyIcon).left && box(emptyIcon).right < box(emptyName).left,
        ...(pop && { popover_in_viewport: inside(box(pop), viewport) }),
        ...(radios.length && {
          ai_radios_aligned_with_labels: radios.length === expectedRadioCount && radios.filter((radio) => radio.selected).length === 1 &&
            radios.every((radio) => Math.abs(radio.labelOffset) <= 0.5 &&
              radio.ringWidth === 16 && radio.ringHeight === 16 && radio.circular &&
              radio.ringRadii.join() === "6.75,7.25" && radio.dotDiameters.join() === "6,8" &&
              Boolean(radio.dotColor) === radio.selected),
        }),
      },
    },
  };
};

return run().then(async (res) => {
  if (step !== "cleanup") await settle();
  return withRect(res);
});
