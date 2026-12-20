package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
)

const (
	previewWideWidth  = 1280
	previewWideHeight = 800
	previewSlimWidth  = 500
	previewSlimHeight = 800
)

type settingsProbeResult struct {
	OK                 bool   `json:"ok"`
	Error              string `json:"error"`
	TabCount           int    `json:"tabCount"`
	NestedButtonCount  int    `json:"nestedButtonCount"`
	VisibleOrphanSeps  int    `json:"visibleOrphanSeps"`
	SkipPillRadius     string `json:"skipPillRadius"`
	HasPopoverStops    bool   `json:"hasPopoverStops"`
	HasRemoveConfirm   bool   `json:"hasRemoveConfirm"`
	SwitchAligned      bool   `json:"switchAligned"`
	CloseButtonFocused bool   `json:"closeButtonFocused"`
	ReopenIdempotent   bool   `json:"reopenIdempotent"`
	AIEngineOffValue   string `json:"aiEngineOffValue"`
	HasRightTabSummary bool   `json:"hasRightTabSummary"`
}

type previewProbeResult struct {
	OK                 bool     `json:"ok"`
	Error              string   `json:"error"`
	NestedButtonCount  int      `json:"nestedButtonCount"`
	TitleAttrCount     int      `json:"titleAttrCount"`
	TooltipPosition    string   `json:"tooltipPosition"`
	TooltipInDialog    bool     `json:"tooltipInDialog"`
	TooltipClamped     bool     `json:"tooltipClamped"`
	HasNewsHost        bool     `json:"hasNewsHost"`
	HasLocalPage       bool     `json:"hasLocalPage"`
	HasMultiCluster    bool     `json:"hasMultiCluster"`
	HasWarnHelper      bool     `json:"hasWarnHelper"`
	HasNeutralLiveDot  bool     `json:"hasNeutralLiveDot"`
	FooterExcludesLive bool     `json:"footerExcludesLive"`
	PartialBadgeText   string   `json:"partialBadgeText"`
	ReassignLabels     []string `json:"reassignLabels"`
	HasReassignNote    bool     `json:"hasReassignNote"`
	RowSkippedPressed  string   `json:"rowSkippedPressed"`
	NarrowOverflowPx   float64  `json:"narrowOverflowPx"`
}

const countNestedButtonsJS = `
const countNestedButtons = (root) => {
  let n = 0;
  for (const btn of root.querySelectorAll("button")) {
    if (btn.parentElement?.closest("button")) n++;
  }
  return n;
};
`

const settingsV11StepJS = countNestedButtonsJS + `
const [modID, step] = arguments;
const base = "chrome://sine/content/" + modID + "/modules/";
const mod = async (name) => import(base + name);
const key = "__zaoV11SettingsState";
return (async () => {
  const { CONFIG } = await mod("config.mjs");
  const { installSettingsTabs } = await mod("prefs-tabs.mjs");
  const { installTactileSwitches, alignSettingRows } = await mod("prefs-switches.mjs");
  const { buildAIPanel, teardownAIPanelObserver } = await mod("prefs-ai-panel.mjs");
  const { openRuleColorPopover } = await mod("rule-color-popover.mjs");
  const {
    buildRulesEditor,
    buildSkipDomainsEditor,
    buildCustomIconsEditor,
    buildBackupRestoreSection,
    teardownRulesPrefObserver,
    teardownSkipPrefObserver,
  } = await mod("widget.mjs");
  const el = (tag, cls = "") => {
    const node = document.createElementNS("http://www.w3.org/1999/xhtml", tag);
    if (cls) node.className = cls;
    return node;
  };

  const ensureDialog = () => {
    if (window[key]?.dialog?.isConnected) return window[key];
    const dialog = el("dialog", "zao-our-dialog");
    dialog.style.cssText = "width: 760px; max-width: 96vw; max-height: 90vh; padding: 16px;";
    const makeRow = (pref, labelText, inputType = "checkbox") => {
      const row = el("div", "zen-setting-row");
      const lbl = el("label");
      lbl.textContent = labelText;
      const ctrl = el(inputType === "menulist" ? "select" : "input");
      if (inputType !== "menulist") ctrl.type = inputType;
      ctrl.setAttribute("preference", pref);
      ctrl.id = pref;
      row.appendChild(lbl);
      row.appendChild(ctrl);
      return row;
    };
    const makeSep = (labelText) => {
      const sep = el("div", "zen-settings-separator");
      sep.setAttribute("data-label", labelText);
      const t = el("span", "separator-label");
      t.textContent = labelText;
      sep.appendChild(t);
      return sep;
    };
    const box = el("div", "sineItemPreferenceDialogContent");
    box.appendChild(makeSep("Group Rules"));
    const rulesEditor = buildRulesEditor([
      { name: "Dev", color: "blue", color2: "cyan", color3: "purple", domains: ["github.com"], titleTerms: [] },
    ]);
    box.appendChild(rulesEditor);
    box.appendChild(makeSep("Look & Feel"));
    box.appendChild(makeRow(CONFIG.MINIMAL_STYLE_PREF, "Minimal style"));
    box.appendChild(makeRow(CONFIG.GRADIENT_STYLE_PREF, "Gradient style", "menulist"));
    box.appendChild(makeRow(CONFIG.PROGRESS_STYLE_PREF, "Progress style", "menulist"));
    box.appendChild(makeRow(CONFIG.PROGRESS_FILL_BY_TABS_PREF, "Fill by tabs"));
    box.appendChild(makeSep("Rule Behavior"));
    box.appendChild(makeRow(CONFIG.SORT_BY_RULE_ORDER_PREF, "Sort by rule order"));
    box.appendChild(makeRow(CONFIG.STRICT_RULES_PREF, "Strict rules"));
    box.appendChild(makeRow(CONFIG.MATCH_MODE_PREF, "Match mode", "menulist"));
    box.appendChild(makeSep("AI Sorting"));
    box.appendChild(makeRow(CONFIG.AI_ENGINE_PREF, "AI engine", "menulist"));
    box.appendChild(makeRow(CONFIG.AI_TITLE_LEARNING_PREF, "Title learning", "menulist"));
    box.appendChild(makeRow(CONFIG.AI_EXISTING_BEHAVIOR_PREF, "Existing", "menulist"));
    box.appendChild(makeRow(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF, "New group", "menulist"));
    box.appendChild(makeRow(CONFIG.AI_OLLAMA_HOST_PREF, "Host", "text"));
    box.appendChild(makeRow(CONFIG.AI_OLLAMA_MODEL_PREF, "Model", "text"));
    box.appendChild(makeRow(CONFIG.AI_OLLAMA_WARMUP_PREF, "Keep warm"));
    box.appendChild(makeRow(CONFIG.AI_LOCAL_BATCH_SIZE_PREF, "Batch size", "text"));
    box.appendChild(makeSep("Skip Domains"));
    const skipEditor = buildSkipDomainsEditor();
    box.appendChild(skipEditor);
    box.appendChild(makeSep("Backup & Restore"));
    const customIconsEditor = buildCustomIconsEditor();
    const backupSection = buildBackupRestoreSection();
    box.appendChild(backupSection);
    const closeBtn = el("button", "zao-close-btn");
    closeBtn.type = "button";
    closeBtn.textContent = "Close";
    dialog.appendChild(box);
    dialog.appendChild(closeBtn);
    document.documentElement.appendChild(dialog);

    const findPrefRow = (d, pref) => d.querySelector('[preference="' + pref + '"]')?.closest(".zen-setting-row") || null;
    const findSeparatorContainer = (d, label) => d.querySelector('.zen-settings-separator[data-label="' + label + '"]') || null;
    const aiPanel = buildAIPanel(dialog, { findPrefRow });
    installSettingsTabs(dialog, {
      aiPanel,
      customIconsEditor,
      skipEditor,
      backupSection,
      findPrefRow,
      findSeparatorContainer,
    });
    alignSettingRows(dialog, findPrefRow);
    installTactileSwitches(dialog);
    dialog.showModal();
    closeBtn.focus();
    window[key] = { dialog, rulesEditor, skipEditor, customIconsEditor, backupSection, aiPanel, closeBtn, findPrefRow, findSeparatorContainer };
    return window[key];
  };

  const ctxState = ensureDialog();
  const { dialog, closeBtn } = ctxState;
  const selectTab = (id) => {
    const tab = dialog.querySelector('[data-zao-tab="' + id + '"]') || dialog.querySelectorAll('[role="tab"]')[
      { appearance: 0, rules: 1, ai: 2, data: 3 }[id] ?? 0
    ];
    if (tab) tab.click();
  };

  if (step === "cleanup") {
    try { teardownAIPanelObserver(); } catch {}
    try { teardownRulesPrefObserver(); } catch {}
    try { teardownSkipPrefObserver(); } catch {}
    document.querySelectorAll(".zao-color-popover").forEach((el) => el.remove());
    try { dialog.close(); } catch {}
    dialog.remove();
    delete window[key];
    return { ok: true };
  }

  if (step === "appearance") {
    selectTab("appearance");
    const tabBar = dialog.querySelector(".zao-tab-bar");
    const tabs = dialog.querySelectorAll('[role="tab"]');
    const visibleOrphanSeps = [...dialog.querySelectorAll(".zen-settings-separator")]
      .filter((sep) => sep.getAttribute("data-label") !== "Group Rules" && !sep.classList.contains("zao-pref-hidden")).length;
    const sw = dialog.querySelector(".zao-sw-input");
    const swTransform = sw ? getComputedStyle(sw).transform : "";
    const hasRightSummary = Boolean(tabBar?.querySelector(".zao-tab-summary"));
    return {
      ok: true,
      tabCount: tabs.length,
      nestedButtonCount: countNestedButtons(dialog),
      visibleOrphanSeps,
      switchAligned: sw ? swTransform === "none" || swTransform === "" : true,
      closeButtonFocused: document.activeElement === closeBtn,
      hasRightTabSummary: hasRightSummary,
    };
  }

  if (step === "popover") {
    const swatch = dialog.querySelector(".zao-swatch") || dialog.appendChild(document.createElement("button"));
    const sampleRule = { name: "Demo", color: "blue", color2: "cyan", color3: "purple" };
    openRuleColorPopover(sampleRule, swatch, { gradientStyle: "left-right", minimalStyle: false, onChange: () => {} });
    const pop = document.querySelector(".zao-color-popover");
    return {
      ok: true,
      hasPopoverStops: Boolean(pop && pop.querySelectorAll(".grad-stop-slot").length === 3),
      nestedButtonCount: pop ? countNestedButtons(pop) : 0,
    };
  }

  if (step === "rules") {
    document.querySelectorAll(".zao-color-popover").forEach((el) => el.remove());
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

  if (step === "data") {
    selectTab("data");
    const pill = dialog.querySelector(".zao-skip-editor .zao-pill") || dialog.querySelector(".zao-pill");
    const skipPillRadius = pill ? getComputedStyle(pill).borderTopLeftRadius : "";
    const removeBtn = dialog.querySelector(".zao-remove-row");
    if (removeBtn) removeBtn.click();
    const hasRemoveConfirm = Boolean(dialog.querySelector(".zao-remove-confirm"));
    // Verify reopen idempotency (second installSettingsTabs call leaves 1 tab bar).
    installSettingsTabs(dialog, {
      aiPanel: ctxState.aiPanel,
      customIconsEditor: ctxState.customIconsEditor,
      skipEditor: ctxState.skipEditor,
      backupSection: ctxState.backupSection,
      findPrefRow: ctxState.findPrefRow,
      findSeparatorContainer: ctxState.findSeparatorContainer,
    });
    const reopenIdempotent = dialog.querySelectorAll(".zao-tab-bar").length === 1;
    return {
      ok: true,
      skipPillRadius,
      hasRemoveConfirm,
      reopenIdempotent,
      nestedButtonCount: countNestedButtons(dialog),
    };
  }

  return { ok: false, error: "unknown step: " + step };
})();
`

const previewModalStepJS = countNestedButtonsJS + `
const [modID, step] = arguments;
const key = "__zaoV11PreviewState";
return (async () => {
  const { showPreviewModal } = await import("chrome://sine/content/" + modID + "/modules/preview-modal.mjs");

  if (step === "open") {
    const plan = {
      newGroups: [
        {
          name: "Reading",
          tabs: [
            { tabId: 1, hostname: "news.ycombinator.com", title: "HN Frontpage" },
            { tabId: 2, hostname: "news.ycombinator.com", title: "HN Show" },
            { tabId: 3, hostname: "", title: "Scratchpad" },
          ],
        },
      ],
      assignedToExisting: [
        { tabInfo: { tabId: 4, hostname: "alpha.example", title: "Alpha" }, groupName: "Live Only" },
        { tabInfo: { tabId: 5, hostname: "github.com", title: "PR 1" }, groupName: "Dev" },
      ],
      rulePatches: [
        {
          groupName: "Dev",
          titleTerms: [{ term: "pull request", warning: "Too broad" }],
        },
      ],
      skipped: [{ tabId: 6, hostname: "solo.example", title: "Solo Tab" }],
    };
    const promise = showPreviewModal({
      plan,
      rules: [{ name: "Dev", color: "blue", color2: "cyan", domains: [] }],
      existingBehavior: "always-add",
      newGroupBehavior: "auto-add",
      gradientStyle: "left-right",
      onAssignToPlanned: async () => ({ assignments: [], skipped: [] }),
      onAssignToExisting: async () => ({ assignments: [], skipped: [] }),
      onReassignToNew: async () => ({ newGroups: [], skipped: [] }),
    });
    window[key] = { promise };
    const dialog = document.querySelector("dialog.zao-preview-dialog");
    const tooltipped = dialog.querySelectorAll("[data-pm-tooltip-key]");
    const titleAttrCount = [...tooltipped].filter((el) => el.hasAttribute("title")).length;
    const labels = [...dialog.querySelectorAll("[data-pm-toggle-domain]")].map((el) => el.getAttribute("data-pm-toggle-domain"));
    const liveDot = dialog.querySelector('[data-pm-toggle-group="Live Only"] .pm-rule-dot');
    const reassignLabels = [...dialog.querySelectorAll("[data-pm-reassign]")].map((el) => el.textContent.trim());
    return {
      ok: true,
      nestedButtonCount: countNestedButtons(dialog),
      titleAttrCount,
      hasNewsHost: labels.includes("news.ycombinator.com"),
      hasLocalPage: labels.includes(""),
      hasMultiCluster: Boolean(dialog.querySelector('[data-pm-toggle-domain="news.ycombinator.com"] .chip-mult')?.textContent === "×2"),
      hasWarnHelper: Boolean(dialog.querySelector(".pm-warn-helper")),
      hasNeutralLiveDot: Boolean(liveDot && liveDot.classList.contains("is-neutral")),
      footerExcludesLive: dialog.querySelector(".pm-footer-meta")?.textContent?.includes("1 domain") || false,
      reassignLabels,
      hasReassignNote: Boolean(dialog.querySelector(".pm-reassign-note") && !dialog.querySelector(".pm-reassign-note").hidden),
    };
  }

  const dialog = document.querySelector("dialog.zao-preview-dialog");
  if (!dialog) return { ok: false, error: "preview dialog not open" };

  if (step === "tooltip") {
    const pill = dialog.querySelector('[data-pm-toggle-domain="news.ycombinator.com"]');
    pill.dispatchEvent(new FocusEvent("focus"));
    const tip = dialog.querySelector(".pm-tooltip");
    const tipRect = tip.getBoundingClientRect();
    return {
      ok: true,
      tooltipInDialog: tip.parentElement === dialog,
      tooltipPosition: getComputedStyle(tip).position,
      tooltipClamped: tipRect.left >= 7 && tipRect.right <= window.innerWidth - 7,
    };
  }

  if (step === "show-titles") {
    dialog.querySelector("#pmShowTitlesBtn").click();
    return { ok: true, nestedButtonCount: countNestedButtons(dialog) };
  }

  if (step === "partial") {
    const tabBtn = dialog.querySelector('[data-pm-toggle-tab="0"]');
    if (tabBtn) tabBtn.click();
    dialog.querySelector("#pmShowTitlesBtn").click();
    const mult = dialog.querySelector('[data-pm-toggle-domain="news.ycombinator.com"] .chip-mult');
    return {
      ok: true,
      partialBadgeText: mult ? mult.textContent.trim() : "",
    };
  }

  if (step === "row-skip") {
    const toggle = dialog.querySelector('[data-pm-toggle-group="Reading"]');
    toggle.click();
    return {
      ok: true,
      rowSkippedPressed: dialog.querySelector('[data-pm-toggle-group="Reading"]').getAttribute("aria-pressed"),
    };
  }

  if (step === "narrow") {
    const overflow = Math.max(0, dialog.scrollWidth - dialog.clientWidth);
    return { ok: true, narrowOverflowPx: overflow };
  }

  if (step === "close") {
    const cancel = [...dialog.querySelectorAll("button")].find((b) => b.textContent.trim() === "Cancel");
    if (cancel) cancel.click();
    await window[key]?.promise;
    delete window[key];
    return { ok: true };
  }

  return { ok: false, error: "unknown step: " + step };
})();
`

func themeLabel(dark bool) string {
	if dark {
		return "dark"
	}
	return "light"
}

func execJSONScript[T any](ctx context.Context, c *MarionetteClient, script string, args []any) (T, error) {
	var zero T
	raw, err := c.ExecuteScript(ctx, script, args)
	if err != nil {
		return zero, err
	}
	var out T
	if err := json.Unmarshal(raw, &out); err != nil {
		return zero, fmt.Errorf("decode script response: %w", err)
	}
	return out, nil
}

func captureShot(ctx context.Context, c *MarionetteClient, outDir, filename string) (string, error) {
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return "", fmt.Errorf("create out dir: %w", err)
	}
	pngBytes, err := c.TakeScreenshot(ctx, false)
	if err != nil {
		return "", fmt.Errorf("take screenshot %s: %w", filename, err)
	}
	path := filepath.Join(outDir, filename)
	if err := os.WriteFile(path, pngBytes, 0o644); err != nil {
		return "", fmt.Errorf("write screenshot %s: %w", path, err)
	}
	return path, nil
}

func recordZeroNested(report *ScenarioReport, name string, count int) {
	report.record(name, count == 0, fmt.Sprintf("nested=%d", count))
}

func evalSettingsChecks(report *ScenarioReport, res settingsProbeResult, step string) {
	switch step {
	case "appearance":
		report.record("settings_four_tabs", res.TabCount == 4, fmt.Sprintf("tabs=%d", res.TabCount))
		recordZeroNested(report, "settings_zero_nested_buttons", res.NestedButtonCount)
		report.record("settings_zero_orphan_separators", res.VisibleOrphanSeps == 0, fmt.Sprintf("orphans=%d", res.VisibleOrphanSeps))
		report.record("settings_switches_aligned", res.SwitchAligned, fmt.Sprintf("aligned=%v", res.SwitchAligned))
		report.record("settings_close_focused", res.CloseButtonFocused, fmt.Sprintf("focused=%v", res.CloseButtonFocused))
		report.record("settings_no_right_tab_summary", !res.HasRightTabSummary, fmt.Sprintf("hasRightSummary=%v", res.HasRightTabSummary))
	case "popover":
		report.record("settings_popover_three_stops", res.HasPopoverStops, fmt.Sprintf("hasStops=%v", res.HasPopoverStops))
		recordZeroNested(report, "settings_popover_zero_nested_buttons", res.NestedButtonCount)
	case "ai":
		report.record("settings_ai_off_writes_canonical", res.AIEngineOffValue == "off", fmt.Sprintf("pref=%q", res.AIEngineOffValue))
	case "data":
		report.record("settings_skip_pill_radius", res.SkipPillRadius == "999px", fmt.Sprintf("radius=%q", res.SkipPillRadius))
		report.record("settings_remove_confirm_shown", res.HasRemoveConfirm, fmt.Sprintf("hasConfirm=%v", res.HasRemoveConfirm))
		report.record("settings_reopen_idempotent", res.ReopenIdempotent, fmt.Sprintf("idempotent=%v", res.ReopenIdempotent))
		recordZeroNested(report, "settings_data_zero_nested_buttons", res.NestedButtonCount)
	}
}

func evalPreviewChecks(report *ScenarioReport, res previewProbeResult, step string) {
	switch step {
	case "open":
		recordZeroNested(report, "preview_zero_nested_buttons", res.NestedButtonCount)
		report.record("preview_zero_title_attrs", res.TitleAttrCount == 0, fmt.Sprintf("titleAttrs=%d", res.TitleAttrCount))
		report.record("preview_preserves_news_host", res.HasNewsHost, fmt.Sprintf("hasNews=%v", res.HasNewsHost))
		report.record("preview_maps_local_page", res.HasLocalPage, fmt.Sprintf("hasLocal=%v", res.HasLocalPage))
		report.record("preview_cluster_mult_badge", res.HasMultiCluster, fmt.Sprintf("hasMult=%v", res.HasMultiCluster))
		report.record("preview_warn_helper_shown", res.HasWarnHelper, fmt.Sprintf("hasWarn=%v", res.HasWarnHelper))
		report.record("preview_live_group_neutral_dot", res.HasNeutralLiveDot, fmt.Sprintf("neutralDot=%v", res.HasNeutralLiveDot))
		report.record("preview_footer_excludes_live", res.FooterExcludesLive, fmt.Sprintf("excludesLive=%v", res.FooterExcludesLive))
		wantLabels := []string{"Planned groups", "Existing groups", "New groups"}
		labelsOK := len(res.ReassignLabels) == len(wantLabels)
		if labelsOK {
			for i := range wantLabels {
				if res.ReassignLabels[i] != wantLabels[i] {
					labelsOK = false
					break
				}
			}
		}
		report.record("preview_reassign_labels", labelsOK, fmt.Sprintf("labels=%v", res.ReassignLabels))
		report.record("preview_reassign_note_visible", res.HasReassignNote, fmt.Sprintf("hasNote=%v", res.HasReassignNote))
	case "tooltip":
		report.record("preview_tooltip_in_dialog_fixed", res.TooltipInDialog && res.TooltipPosition == "fixed", fmt.Sprintf("inDialog=%v pos=%q", res.TooltipInDialog, res.TooltipPosition))
		report.record("preview_tooltip_clamped", res.TooltipClamped, fmt.Sprintf("clamped=%v", res.TooltipClamped))
	case "partial":
		report.record("preview_partial_badge", res.PartialBadgeText == "1/2", fmt.Sprintf("badge=%q", res.PartialBadgeText))
	case "row-skip":
		report.record("preview_row_skipped", res.RowSkippedPressed == "false", fmt.Sprintf("aria-pressed=%q", res.RowSkippedPressed))
	case "narrow":
		report.record("preview_narrow_no_overflow", res.NarrowOverflowPx <= 2, fmt.Sprintf("overflow=%.1fpx", res.NarrowOverflowPx))
	}
}

// runSettingsV11 opens the v1.1.0 tabbed settings UI in live Zen chrome scope,
// checks layout/a11y invariants, and captures dark or light PNG screenshots.
func runSettingsV11(ctx context.Context, c *MarionetteClient, profile *Profile, outDir string, dark bool) (report *ScenarioReport, runErr error) {
	report = &ScenarioReport{Scenario: scenarioSettingsV11}
	env, finish, err := beginScenario(ctx, c, profile, report, outDir)
	if err != nil {
		return report, err
	}
	defer finish(&runErr)
	_ = env
	defer func() {
		_, _ = execJSONScript[settingsProbeResult](ctx, c, settingsV11StepJS, []any{profile.ModID, "cleanup"})
	}()

	theme := themeLabel(dark)
	for _, step := range []string{"appearance", "popover", "rules", "ai", "data"} {
		res, err := execJSONScript[settingsProbeResult](ctx, c, settingsV11StepJS, []any{profile.ModID, step})
		if err != nil {
			return report, fmt.Errorf("settings-v11 step %s: %w", step, err)
		}
		if !res.OK {
			return report, fmt.Errorf("settings-v11 step %s failed: %s", step, res.Error)
		}
		evalSettingsChecks(report, res, step)
		shot, err := captureShot(ctx, c, outDir, fmt.Sprintf("settings-v11-%s-%s.png", step, theme))
		if err != nil {
			return report, err
		}
		report.SheetPath = shot
	}
	return report, nil
}

// runPreviewModal opens the v1.1.0 Preview Modal in live Zen chrome scope,
// verifies domain pills, tooltips, live-group stats, Re-assign bar, and captures
// wide (1280x800) and narrow (500x800) PNG screenshots in dark or light mode.
func runPreviewModal(ctx context.Context, c *MarionetteClient, profile *Profile, outDir string, dark bool) (report *ScenarioReport, runErr error) {
	report = &ScenarioReport{Scenario: scenarioPreviewModal}
	env, finish, err := beginScenario(ctx, c, profile, report, outDir)
	if err != nil {
		return report, err
	}
	defer finish(&runErr)
	_ = env
	defer func() {
		_, _ = c.ExecuteScript(ctx, fmt.Sprintf("window.resizeTo(%d, %d); return true;", previewWideWidth, previewWideHeight), nil)
		_, _ = execJSONScript[previewProbeResult](ctx, c, previewModalStepJS, []any{profile.ModID, "close"})
	}()

	theme := themeLabel(dark)
	for _, step := range []string{"open", "tooltip", "show-titles", "partial", "row-skip", "narrow"} {
		if step == "narrow" {
			if _, err := c.ExecuteScript(ctx, fmt.Sprintf("window.resizeTo(%d, %d); return true;", previewSlimWidth, previewSlimHeight), nil); err != nil {
				return report, fmt.Errorf("resize narrow viewport: %w", err)
			}
		}
		res, err := execJSONScript[previewProbeResult](ctx, c, previewModalStepJS, []any{profile.ModID, step})
		if err != nil {
			return report, fmt.Errorf("preview-modal step %s: %w", step, err)
		}
		if !res.OK {
			return report, fmt.Errorf("preview-modal step %s failed: %s", step, res.Error)
		}
		evalPreviewChecks(report, res, step)
		shot, err := captureShot(ctx, c, outDir, fmt.Sprintf("preview-modal-%s-%s.png", step, theme))
		if err != nil {
			return report, err
		}
		report.SheetPath = shot
	}
	return report, nil
}
