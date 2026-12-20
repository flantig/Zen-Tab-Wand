package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

const (
	previewWideWidth   = 1280
	previewWideHeight  = 1000
	previewSlimWidth   = 500
	previewSlimHeight  = 800
	settingsTallHeight = 1200
	transitionSettle   = 180 * time.Millisecond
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
	IntentCardCount    int    `json:"intentCardCount"`
	RadioDotCount      int    `json:"radioDotCount"`
	DrawerOpen         bool   `json:"drawerOpen"`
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

//go:embed js/settings_v11.js
var settingsV11Body string

var settingsV11StepJS = countNestedButtonsJS + settingsV11Body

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
        {
          name: "Travel",
          tabs: [
            { tabId: 7, hostname: "flights.google.com", title: "Nonstop flights from New York to Tokyo" },
            { tabId: 8, hostname: "seat61.com", title: "How to ride the Shinkansen from Tokyo to Kyoto" },
          ],
        },
      ],
      assignedToExisting: [
        { tabInfo: { tabId: 4, hostname: "alpha.example", title: "Alpha" }, groupName: "Live Only" },
        { tabInfo: { tabId: 5, hostname: "github.com", title: "PR 1" }, groupName: "Dev" },
        { tabInfo: { tabId: 9, hostname: "linear.app", title: "ZEN-142 Fix keyboard focus ring" }, groupName: "Dev" },
      ],
      rulePatches: [
        {
          groupName: "Dev",
          titleTerms: [
            { term: "AniDay" },
            { term: "flantig" },
            { term: "dashboard", warning: "Generic word 'dashboard' may match unrelated tabs" },
          ],
        },
      ],
      skipped: [
        { tabId: 6, hostname: "en.wikipedia.org", title: "List of minor planets: 202001 to 203000" },
        { tabId: 10, hostname: "weather.gov", title: "7-day forecast for Brooklyn, NY" },
      ],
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
      footerExcludesLive: dialog.querySelector(".pm-footer-meta")?.textContent?.includes("2 domains") || false,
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

// resizeWindow resizes the Zen chrome window via chrome JS (Zen treats
// --window-size as a URL outside --screenshot, so this is the only reliable path).
func resizeWindow(ctx context.Context, c *MarionetteClient, width, height int) error {
	_, err := c.ExecuteScript(ctx, fmt.Sprintf("window.resizeTo(%d, %d); return true;", width, height), nil)
	return err
}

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

func waitSettle(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func captureShot(ctx context.Context, c *MarionetteClient, outDir, filename string) (string, error) {
	if err := waitSettle(ctx, transitionSettle); err != nil {
		return "", err
	}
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
	case "ai-ollama":
		report.record("settings_intent_cards_with_radio_dots", res.IntentCardCount == 4 && res.RadioDotCount == 4, fmt.Sprintf("cards=%d dots=%d", res.IntentCardCount, res.RadioDotCount))
		recordZeroNested(report, "settings_ai_ollama_zero_nested_buttons", res.NestedButtonCount)
	case "ai-drawer":
		report.record("settings_ai_drawer_opens", res.DrawerOpen, fmt.Sprintf("open=%v", res.DrawerOpen))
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

// v11Run describes one v1.1.0 screenshot scenario: a probe script driven step by
// step, with per-step assertions and a screenshot after each step.
type v11Run[T any] struct {
	scenario   string
	script     string
	steps      []string
	cleanup    string
	filePrefix string
	width      int
	height     int
	status     func(T) (ok bool, errMsg string)
	evaluate   func(*ScenarioReport, T, string)
	beforeStep func(ctx context.Context, c *MarionetteClient, step string) error
}

// runV11Steps sizes the window, then for each step runs the probe script, records
// its assertions, and saves "<filePrefix>-<step>-<theme>.png". The cleanup step runs
// on exit (even after failures) so the tab or dialog never leaks into later runs.
func runV11Steps[T any](ctx context.Context, c *MarionetteClient, profile *Profile, outDir string, dark bool, cfg v11Run[T]) (report *ScenarioReport, runErr error) {
	report = &ScenarioReport{Scenario: cfg.scenario}
	_, finish, err := beginScenario(ctx, c, profile, report, outDir)
	if err != nil {
		return report, err
	}
	defer finish(&runErr)
	defer func() {
		_, _ = execJSONScript[T](ctx, c, cfg.script, []any{profile.ModID, cfg.cleanup})
	}()
	if err := resizeWindow(ctx, c, cfg.width, cfg.height); err != nil {
		return report, fmt.Errorf("resize %s viewport: %w", cfg.scenario, err)
	}

	theme := themeLabel(dark)
	for _, step := range cfg.steps {
		if cfg.beforeStep != nil {
			if err := cfg.beforeStep(ctx, c, step); err != nil {
				return report, fmt.Errorf("%s step %s setup: %w", cfg.scenario, step, err)
			}
		}
		res, err := execJSONScript[T](ctx, c, cfg.script, []any{profile.ModID, step})
		if err != nil {
			return report, fmt.Errorf("%s step %s: %w", cfg.scenario, step, err)
		}
		if ok, errMsg := cfg.status(res); !ok {
			return report, fmt.Errorf("%s step %s failed: %s", cfg.scenario, step, errMsg)
		}
		cfg.evaluate(report, res, step)
		shot, err := captureShot(ctx, c, outDir, fmt.Sprintf("%s-%s-%s.png", cfg.filePrefix, step, theme))
		if err != nil {
			return report, err
		}
		report.SheetPath = shot
	}
	return report, nil
}

// runSettingsV11 opens the real Sine settings page (about:preferences) in a tab,
// opens the Zen Tab Wand dialog, checks layout/a11y invariants, and captures dark
// or light PNG screenshots. The window is taller so tall tabs fit unscrolled.
func runSettingsV11(ctx context.Context, c *MarionetteClient, profile *Profile, outDir string, dark bool) (*ScenarioReport, error) {
	return runV11Steps(ctx, c, profile, outDir, dark, v11Run[settingsProbeResult]{
		scenario:   scenarioSettingsV11,
		script:     settingsV11StepJS,
		steps:      []string{"appearance", "popover", "rules", "ai", "ai-ollama", "ai-drawer", "data"},
		cleanup:    "cleanup",
		filePrefix: "settings-v11",
		width:      previewWideWidth,
		height:     settingsTallHeight,
		status:     func(r settingsProbeResult) (bool, string) { return r.OK, r.Error },
		evaluate:   evalSettingsChecks,
	})
}

// runPreviewModal opens the v1.1.0 Preview Modal in live Zen chrome scope,
// verifies domain pills, tooltips, live-group stats, Re-assign bar, and captures
// wide (1280x1000) and narrow (500x800) PNG screenshots in dark or light mode.
func runPreviewModal(ctx context.Context, c *MarionetteClient, profile *Profile, outDir string, dark bool) (*ScenarioReport, error) {
	return runV11Steps(ctx, c, profile, outDir, dark, v11Run[previewProbeResult]{
		scenario:   scenarioPreviewModal,
		script:     previewModalStepJS,
		steps:      []string{"open", "tooltip", "show-titles", "partial", "row-skip", "narrow"},
		cleanup:    "close",
		filePrefix: "preview-modal",
		width:      previewWideWidth,
		height:     previewWideHeight,
		status:     func(r previewProbeResult) (bool, string) { return r.OK, r.Error },
		evaluate:   evalPreviewChecks,
		beforeStep: func(ctx context.Context, c *MarionetteClient, step string) error {
			if step != "narrow" {
				return nil
			}
			return resizeWindow(ctx, c, previewSlimWidth, previewSlimHeight)
		},
	})
}
