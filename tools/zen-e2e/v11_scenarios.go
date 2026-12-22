package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

const (
	previewWideWidth     = 1280
	previewWideHeight    = 1000
	previewSlimWidth     = 500
	previewSlimHeight    = 800
	settingsTallHeight   = 1200
	settingsNarrowWidth  = 1000 // below the 94vw cap, above the 728px column
	settingsCompactWidth = 620  // about 426px beside the sidebar, so the match editors must shrink
	transitionSettle     = 180 * time.Millisecond
)

// shotRect is the dialog bounds in window-screenshot pixels, reported by the probe
// scripts so side-by-side comparisons can crop screenshots to the dialog.
type shotRect struct {
	X        float64         `json:"x"`
	Y        float64         `json:"y"`
	W        float64         `json:"w"`
	H        float64         `json:"h"`
	View     map[string]any  `json:"view,omitempty"`
	Geometry map[string]any  `json:"geometry,omitempty"`
	Checks   map[string]bool `json:"checks,omitempty"`
}

type settingsProbeResult struct {
	OK                 bool      `json:"ok"`
	Error              string    `json:"error"`
	TabCount           int       `json:"tabCount"`
	NestedButtonCount  int       `json:"nestedButtonCount"`
	VisibleOrphanSeps  int       `json:"visibleOrphanSeps"`
	SkipPillRadius     string    `json:"skipPillRadius"`
	HasPopoverStops    bool      `json:"hasPopoverStops"`
	SwitchAligned      bool      `json:"switchAligned"`
	CloseButtonFocused bool      `json:"closeButtonFocused"`
	ReopenIdempotent   bool      `json:"reopenIdempotent"`
	AIEngineOffValue   string    `json:"aiEngineOffValue"`
	HasRightTabSummary bool      `json:"hasRightTabSummary"`
	IntentCardCount    int       `json:"intentCardCount"`
	RadioDotCount      int       `json:"radioDotCount"`
	DrawerOpen         bool      `json:"drawerOpen"`
	ScrollTop          float64   `json:"scrollTop"`
	TopBarSticky       bool      `json:"topBarSticky"`
	Rect               *shotRect `json:"rect"`
}

type previewProbeResult struct {
	OK                bool            `json:"ok"`
	Error             string          `json:"error"`
	NestedButtonCount int             `json:"nestedButtonCount"`
	TitleAttrCount    int             `json:"titleAttrCount"`
	TooltipPosition   string          `json:"tooltipPosition"`
	TooltipInDialog   bool            `json:"tooltipInDialog"`
	TooltipClamped    bool            `json:"tooltipClamped"`
	HasNewsHost       bool            `json:"hasNewsHost"`
	HasMultiCluster   bool            `json:"hasMultiCluster"`
	HasWarnHelper     bool            `json:"hasWarnHelper"`
	PartialBadgeText  string          `json:"partialBadgeText"`
	ReassignLabels    []string        `json:"reassignLabels"`
	HasReassignNote   bool            `json:"hasReassignNote"`
	RowSkippedPressed string          `json:"rowSkippedPressed"`
	NarrowOverflowPx  float64         `json:"narrowOverflowPx"`
	Checks            map[string]bool `json:"checks"`
	Rect              *shotRect       `json:"rect"`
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

const v11LayoutJS = `
const viewMetrics = (view, dialog) => ({
  outer: [window.outerWidth, window.outerHeight],
  chrome: [window.innerWidth, window.innerHeight],
  viewport: [view.innerWidth, view.innerHeight],
  dpr: window.devicePixelRatio,
  theme: view.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
  background: view.getComputedStyle(dialog).backgroundColor,
});
const center = (box) => [box.left + box.width / 2, box.top + box.height / 2];
const iconOffset = (control) => {
  const icon = control?.querySelector("svg");
  if (!icon) return null;
  const [x, y] = center(control.getBoundingClientRect());
  const [ix, iy] = center(icon.getBoundingClientRect());
  return [ix - x, iy - y];
};
const centered = (offset) => Boolean(offset?.every((px) => Math.abs(px) <= 0.5));
const horizontalFit = (element) => element.scrollWidth <= element.clientWidth + 1;
const inside = (inner, outer) => inner.width > 0 && inner.height > 0 &&
  inner.left >= outer.left - 1 && inner.right <= outer.right + 1 &&
  inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1;
`

var settingsV11StepJS = countNestedButtonsJS + v11LayoutJS + settingsV11Body

const settingsGripHoverTargetJS = `
const { dialog, tab } = window.__zaoV11SettingsState;
const name = dialog.querySelector(".zao-group-name");
dialog.querySelector(".sineItemPreferenceDialogTopBar > button:not(.zao-support-btn)").focus();
name.scrollIntoView({ block: "center", behavior: "instant" });
const nameBox = name.getBoundingClientRect();
const browser = tab.linkedBrowser.getBoundingClientRect();
return [browser.left + nameBox.left + nameBox.width / 2, browser.top + nameBox.top + nameBox.height / 2];
`

const previewModalStepJS = countNestedButtonsJS + v11LayoutJS + `
const [modID, step] = arguments;
const key = "__zaoV11PreviewState";
const run = async () => {
  const { showPreviewModal } = await import("chrome://sine/content/" + modID + "/modules/preview-modal.mjs");

  if (step === "open" || step.startsWith("brainstorm-open")) {
    const brainstorm = step !== "open";
    const { BRAINSTORM_REVIEW_POLICY } = await import("chrome://sine/content/" + modID + "/modules/ai-engine-fields.mjs");
    // Mirrors prototype v5b's "Review & Learn + Title Terms" scenario so screenshots compare 1:1.
    const plan = {
      newGroups: [
        {
          name: "Reading",
          tabs: [
            { tabId: 1, hostname: "news.ycombinator.com", title: "Show HN: A minimal local-first RSS reader built in Rust" },
            { tabId: 2, hostname: "news.ycombinator.com", title: "Ask HN: What tools do you use to organize research tabs?" },
            { tabId: 3, hostname: "lwn.net", title: "Kernel release cycle updates and upcoming scheduler changes" },
            { tabId: 4, hostname: "www.arstechnica.com", title: "Long-term benchmarks on SSD endurance under mixed workloads" },
          ],
        },
        {
          name: "Travel",
          tabs: [
            { tabId: 5, hostname: "flights.google.com", title: "Nonstop flights from New York to Tokyo in October" },
            { tabId: 6, hostname: "seat61.com", title: "How to ride the Shinkansen from Tokyo to Kyoto by rail pass" },
          ],
        },
      ],
      assignedToExisting: [
        { tabInfo: { tabId: 7, hostname: "linear.app", title: "ZEN-142 Fix keyboard focus ring in group rule inputs" }, groupName: "Dev" },
        { tabInfo: { tabId: 8, hostname: "crates.io", title: "serde_json - Rust JSON serialization and deserialization library" }, groupName: "Dev" },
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
        { tabId: 9, hostname: "en.wikipedia.org", title: "List of minor planets: 202001 to 203000" },
        { tabId: 10, hostname: "weather.gov", title: "7-day forecast for Brooklyn, NY with hourly precipitation" },
      ],
    };
    const degraded = step.includes("degraded");
    if (degraded) {
      // Three tabs that stay in place plus two that exhausted their retries, and a failed final merge.
      const extra = ["docs.python.org", "example.org", "forum.example.net"]
        .map((hostname, index) => ({ tabId: 11 + index, hostname, title: "Untitled page " + (index + 1) }));
      plan.skipped.push(...extra);
      plan.unsorted = extra.slice(1);
      plan.mergeFailed = true;
    }
    const withWebURL = (tab) => ({ ...tab, url: "https://" + tab.hostname + "/" });
    for (const group of plan.newGroups) group.tabs = group.tabs.map(withWebURL);
    for (const assignment of plan.assignedToExisting) assignment.tabInfo = withWebURL(assignment.tabInfo);
    const promise = showPreviewModal({
      plan,
      rules: [{ name: "Dev", color: "#7aa2f7", color2: "#7dcfff", domains: [] }],
      policy: brainstorm ? BRAINSTORM_REVIEW_POLICY : undefined,
      existingBehavior: "always-add",
      newGroupBehavior: "auto-add",
      gradientStyle: "left-right",
      onAssignToPlanned: async () => ({ assignments: [], skipped: [] }),
      onAssignToExisting: async () => ({ assignments: [], skipped: [] }),
      onReassignToNew: async () => ({ newGroups: [], skipped: [] }),
    });
    window[key] = { promise };
    const dialog = document.querySelector("dialog.zao-preview-dialog");
    if (brainstorm) {
      const chips = [...dialog.querySelectorAll("[data-pm-state]")];
      const saveAlls = [...dialog.querySelectorAll(".pm-save-all")];
      const focus = chips.find((chip) => chip.dataset.pmToggleDomain === "linear.app");
      focus?.focus();
      return {
        ok: true,
        checks: {
          no_checkboxes: dialog.querySelectorAll("input").length === 0,
          chips_start_as_move: chips.length === 7 && chips.every((chip) =>
            chip.dataset.pmState === "move" && chip.getAttribute("aria-label").endsWith(": will move")),
          save_all_per_saveable_group: saveAlls.length === 3 &&
            saveAlls.every((chip) => chip.getAttribute("aria-pressed") === "false"),
          chip_can_take_focus: Boolean(focus && document.activeElement === focus),
          ...(degraded && {
            subtitle_counts_failed_tabs: dialog.querySelector(".pm-subtitle").textContent.includes("3 stay in place, 2 failed."),
            merge_note_announced: dialog.getAttribute("aria-describedby").split(" ").includes("pmMergeNote"),
          }),
          chips_fit_dialog: horizontalFit(dialog) && [...chips, ...saveAlls].every((chip) => {
            const bounds = chip.getBoundingClientRect();
            const outer = dialog.getBoundingClientRect();
            return bounds.left >= outer.left - 1 && bounds.right <= outer.right + 1;
          }),
        },
      };
    }
    const tooltipped = dialog.querySelectorAll("[data-pm-tooltip-key]");
    const titleAttrCount = [...tooltipped].filter((el) => el.hasAttribute("title")).length;
    const labels = [...dialog.querySelectorAll("[data-pm-toggle-domain]")].map((el) => el.getAttribute("data-pm-toggle-domain"));
    const reassignLabels = [...dialog.querySelectorAll("[data-pm-reassign]")].map((el) => el.textContent.trim());
    return {
      ok: true,
      nestedButtonCount: countNestedButtons(dialog),
      titleAttrCount,
      hasNewsHost: labels.includes("news.ycombinator.com"),
      hasMultiCluster: Boolean(dialog.querySelector('[data-pm-toggle-domain="news.ycombinator.com"] .chip-mult')?.textContent === "×2"),
      hasWarnHelper: Boolean(dialog.querySelector(".pm-warn-helper")),
      reassignLabels,
      hasReassignNote: Boolean(dialog.querySelector(".pm-reassign-note") && !dialog.querySelector(".pm-reassign-note").hidden),
    };
  }

  const dialog = document.querySelector("dialog.zao-preview-dialog");
  if (step === "brainstorm-cancel") {
    dialog?.dispatchEvent(new Event("cancel", { cancelable: true }));
    const closed = !dialog?.isConnected;
    return {
      ok: true,
      checks: { dialog_close_request_cancels_plan: closed && (await window[key].promise) === null },
    };
  }
  if (!dialog) return { ok: false, error: "preview dialog not open" };

  const chip = (host) => dialog.querySelector('[data-pm-toggle-domain="' + host + '"]');
  const footerText = () => dialog.querySelector(".pm-footer-meta").textContent;
  if (step === "brainstorm-space" || step === "brainstorm-enter") {
    const want = step === "brainstorm-space" ? "skip" : "save";
    return {
      ok: true,
      checks: {
        key_cycles_focused_chip: chip("linear.app").dataset.pmState === want,
        other_chips_unchanged: chip("crates.io").dataset.pmState === "move",
        focus_preserved_after_rerender: document.activeElement === chip("linear.app"),
        footer_counts_saves: footerText() === (want === "save" ? "1 rule change selected" : "No rules changed"),
      },
    };
  }

  if (step.startsWith("brainstorm-save-all")) {
    const saveAll = () => dialog.querySelector('[aria-label="Save all sites in Reading to Group Rules"]');
    saveAll().click();
    chip("seat61.com").click();
    if (chip("linear.app").dataset.pmState === "move") {
      chip("linear.app").click();
      chip("linear.app").click();
    }
    document.activeElement?.blur(); // a focused chip keeps its tooltip, which takes the first close request
    return {
      ok: true,
      checks: {
        save_all_reads_pressed: saveAll().getAttribute("aria-pressed") === "true",
        group_chips_saved: ["news.ycombinator.com", "lwn.net", "www.arstechnica.com"]
          .every((host) => chip(host).dataset.pmState === "save"),
        single_chip_skipped: chip("seat61.com").dataset.pmState === "skip",
        footer_counts_saves: footerText() === "2 rule changes selected",
      },
    };
  }

  if (step === "brainstorm-apply") {
    chip("linear.app").click();
    chip("linear.app").click();
    dialog.querySelector(".zao-preview-btn-apply").click();
    if (dialog.open) return { ok: false, error: "Brainstorm Apply left the dialog open" };
    const approvals = (await window[key].promise)?.ruleApprovals;
    return {
      ok: true,
      checks: {
        apply_returns_only_the_saved_host: approvals?.existingDomains.size === 1 &&
          approvals.existingDomains.get("Dev")?.size === 1 &&
          approvals.existingDomains.get("Dev").has("linear.app") && approvals.newRules.size === 0,
      },
    };
  }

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

  if (step === "narrow" || step === "narrow-open") {
    if (step === "narrow") dialog.querySelector("#pmShowTitlesBtn").click();
    const overflow = Math.max(0, dialog.scrollWidth - dialog.clientWidth);
    return { ok: true, narrowOverflowPx: overflow };
  }

  const nameButton = (name) => [...dialog.querySelectorAll(".pm-group-rename")].find((b) => b.textContent === name);
  const nameInput = () => dialog.querySelector(".pm-group-rename-input");
  const names = () => [...dialog.querySelectorAll(".pm-group-rename")].map((b) => b.textContent);

  if (step === "rename-open" || step === "rename-compact") {
    const button = nameButton(names()[0]);
    const dashed = getComputedStyle(button).borderBottomStyle === "dashed";
    button.click();
    nameInput().value = "travel";
    const bounds = nameInput().getBoundingClientRect();
    return {
      ok: true,
      checks: {
        name_is_dashed: dashed,
        field_focused_and_named: document.activeElement === nameInput() &&
          nameInput().getAttribute("aria-label").startsWith("New group name for "),
        field_inside_dialog: bounds.width > 0 && bounds.right <= dialog.getBoundingClientRect().right,
      },
    };
  }

  if (step === "rename-escape") {
    return {
      ok: true,
      checks: {
        escape_keeps_dialog_and_name: dialog.open && !nameInput() && names().join() === "Reading,Travel",
        escape_returns_focus: document.activeElement === nameButton("Reading"),
      },
    };
  }

  if (step === "rename-merge") {
    return {
      ok: true,
      checks: {
        enter_merges_into_one_group: dialog.open && names().join() === "Travel",
        merge_focuses_target: document.activeElement === nameButton("Travel"),
      },
    };
  }

  if (step === "close") {
    const cancel = [...dialog.querySelectorAll("button")].find((b) => b.textContent.trim() === "Cancel");
    if (cancel) cancel.click();
    await window[key]?.promise;
    delete window[key];
    return { ok: true };
  }

  return { ok: false, error: "unknown step: " + step };
};

// Attaches the dialog bounds in window-screenshot pixels for the crop sidecar.
const withRect = (res) => {
  const dialog = document.querySelector("dialog.zao-preview-dialog");
  if (!res.ok || !dialog) return res;
  const b = dialog.getBoundingClientRect();
  const dpr = window.devicePixelRatio;
  const body = dialog.querySelector(".pm-body");
  const header = dialog.querySelector(".pm-header");
  const footer = dialog.querySelector(".pm-footer");
  const apply = footer.querySelector(".zao-preview-btn-apply");
  const strips = [...body.querySelectorAll(".pm-pill-strip, .pm-chip-row")];
  const titles = [...body.querySelectorAll(".pm-tab-title")];
  const bodyBox = body.getBoundingClientRect();
  const scrollTop = body.scrollTop;
  body.scrollTop = body.scrollHeight;
  const last = body.querySelector(".pm-reassign-note:not([hidden])");
  const bodyEndReachable = last ? inside(last.getBoundingClientRect(), bodyBox) :
    body.scrollTop + body.clientHeight >= body.scrollHeight - 1;
  body.scrollTop = scrollTop;
  const close = dialog.querySelector(".zao-preview-close");
  const offset = iconOffset(close);
  return {
    ...res,
    rect: {
      x: b.left * dpr, y: b.top * dpr, w: b.width * dpr, h: b.height * dpr,
      view: viewMetrics(window, dialog),
      geometry: {
        dialogRadius: getComputedStyle(dialog).borderTopLeftRadius,
        closeRadius: getComputedStyle(close).borderTopLeftRadius,
        closeOffset: offset,
        bodyScrollRange: body.scrollHeight - body.clientHeight,
        chipRows: strips.map((strip) => new Set([...strip.children].map((chip) => chip.offsetTop)).size),
        truncatedTitles: titles.filter((title) => title.scrollWidth > title.clientWidth).length,
      },
      checks: {
        dialog_in_viewport: inside(b, { left: 0, right: innerWidth, top: 0, bottom: innerHeight }),
        no_horizontal_overflow: [dialog, body, header, footer, ...strips].every(horizontalFit),
        footer_and_body_end_reachable: inside(apply.getBoundingClientRect(), b) && bodyEndReachable,
        close_icon_centered: centered(offset),
        ...(titles.length > 0 && {
          titles_use_ellipsis: titles.every((title) => getComputedStyle(title).textOverflow === "ellipsis"),
        }),
      },
    },
  };
};

return run().then(withRect);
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

// writeRectSidecar saves the probe-reported dialog bounds next to the screenshot as
// "<shot>.rect.json" (a no-op when the scenario or step reports none).
func writeRectSidecar[T any](shot string, rect func(T) *shotRect, res T) error {
	if rect == nil {
		return nil
	}
	r := rect(res)
	if r == nil {
		return nil
	}
	raw, err := json.Marshal(r)
	if err != nil {
		return fmt.Errorf("encode rect sidecar: %w", err)
	}
	return os.WriteFile(strings.TrimSuffix(shot, ".png")+".rect.json", raw, 0o644)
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
		report.record("settings_intent_cards_with_radio_dots", res.IntentCardCount == 5 && res.RadioDotCount == 5, fmt.Sprintf("cards=%d dots=%d", res.IntentCardCount, res.RadioDotCount))
		recordZeroNested(report, "settings_ai_ollama_zero_nested_buttons", res.NestedButtonCount)
	case "ai-drawer":
		report.record("settings_ai_drawer_opens", res.DrawerOpen, fmt.Sprintf("open=%v", res.DrawerOpen))
	case "scrolled":
		report.record("settings_topbar_sticky_when_scrolled", res.ScrollTop > 0 && res.TopBarSticky, fmt.Sprintf("scrollTop=%.0f sticky=%v", res.ScrollTop, res.TopBarSticky))
	case "data":
		report.record("settings_skip_pill_radius", res.SkipPillRadius == "999px", fmt.Sprintf("radius=%q", res.SkipPillRadius))
		report.record("settings_reopen_idempotent", res.ReopenIdempotent, fmt.Sprintf("idempotent=%v", res.ReopenIdempotent))
		recordZeroNested(report, "settings_data_zero_nested_buttons", res.NestedButtonCount)
	}
}

func evalPreviewChecks(report *ScenarioReport, res previewProbeResult, step string) {
	for _, check := range slices.Sorted(maps.Keys(res.Checks)) {
		report.record("preview_"+step+"_"+check, res.Checks[check], "")
	}
	switch step {
	case "open":
		recordZeroNested(report, "preview_zero_nested_buttons", res.NestedButtonCount)
		report.record("preview_zero_title_attrs", res.TitleAttrCount == 0, fmt.Sprintf("titleAttrs=%d", res.TitleAttrCount))
		report.record("preview_preserves_news_host", res.HasNewsHost, fmt.Sprintf("hasNews=%v", res.HasNewsHost))
		report.record("preview_cluster_mult_badge", res.HasMultiCluster, fmt.Sprintf("hasMult=%v", res.HasMultiCluster))
		report.record("preview_warn_helper_shown", res.HasWarnHelper, fmt.Sprintf("hasWarn=%v", res.HasWarnHelper))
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
	case "narrow", "narrow-open":
		report.record("preview_"+step+"_no_overflow", res.NarrowOverflowPx <= 2, fmt.Sprintf("overflow=%.1fpx", res.NarrowOverflowPx))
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
	rect       func(T) *shotRect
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
		if cfg.rect != nil {
			if rect := cfg.rect(res); rect != nil {
				for _, check := range slices.Sorted(maps.Keys(rect.Checks)) {
					report.record(cfg.scenario+"_"+step+"_"+check, rect.Checks[check], "")
				}
			}
		}
		shot, err := captureShot(ctx, c, outDir, fmt.Sprintf("%s-%s-%s.png", cfg.filePrefix, step, theme))
		if err != nil {
			return report, err
		}
		report.SheetPath = shot
		if err := writeRectSidecar(shot, cfg.rect, res); err != nil {
			return report, err
		}
	}
	return report, nil
}

// runSettingsV11 opens the real Sine settings page (about:preferences) in a tab,
// opens the Zen Tab Wand dialog, checks layout/a11y invariants, and captures dark
// or light PNG screenshots. The window is taller so tall tabs fit unscrolled.
func runSettingsV11(ctx context.Context, c *MarionetteClient, profile *Profile, outDir string, dark bool, win windowSize) (*ScenarioReport, error) {
	return runV11Steps(ctx, c, profile, outDir, dark, v11Run[settingsProbeResult]{
		scenario: scenarioSettingsV11,
		script:   settingsV11StepJS,
		steps: []string{
			"appearance", "popover", "rules", "ai", "ai-ollama", "ai-radio", "ai-drawer",
			"ai-auto-tidy", "ai-custom", "ai-brainstorm", "data", "grip-hover", "confirm", "scrolled", "edge-popover", "dense",
			"dense-narrow", "dense-compact", "ai-brainstorm-compact", "ai-custom-compact",
			"rules-compact",
		},
		cleanup:    "cleanup",
		filePrefix: "settings-v11",
		width:      win.orDefault(previewWideWidth, settingsTallHeight).w,
		height:     win.orDefault(previewWideWidth, settingsTallHeight).h,
		status:     func(r settingsProbeResult) (bool, string) { return r.OK, r.Error },
		evaluate:   evalSettingsChecks,
		rect:       func(r settingsProbeResult) *shotRect { return r.Rect },
		beforeStep: func(ctx context.Context, c *MarionetteClient, step string) error {
			size := win.orDefault(previewWideWidth, settingsTallHeight)
			// Keep diagnostics after the captures at the requested viewport.
			switch step {
			case "grip-hover":
				var method string
				point, err := execJSONScript[[2]float64](ctx, c, settingsGripHoverTargetJS, nil)
				if err != nil {
					return err
				}
				return movePointer(ctx, c, point[0], point[1], &method)
			case "confirm":
				var method string
				return movePointer(ctx, c, 4, 4, &method)
			case "scrolled":
				return resizeWindow(ctx, c, size.w, min(size.h, 600))
			case "edge-popover":
				return resizeWindow(ctx, c, size.w, min(size.h, 440))
			case "dense":
				return resizeWindow(ctx, c, size.w, size.h)
			case "dense-narrow":
				return resizeWindow(ctx, c, settingsNarrowWidth, size.h)
			case "dense-compact":
				return resizeWindow(ctx, c, settingsCompactWidth, size.h)
			default:
				return nil
			}
		},
	})
}

// runPreviewModal opens the v1.1.0 Preview Modal in live Zen chrome scope,
// verifies domain pills, tooltips, live-group stats, Re-assign bar, and captures
// wide (1280x1000) and narrow (500x800) PNG screenshots in dark or light mode.
func runPreviewModal(ctx context.Context, c *MarionetteClient, profile *Profile, outDir string, dark bool, win windowSize) (*ScenarioReport, error) {
	return runV11Steps(ctx, c, profile, outDir, dark, v11Run[previewProbeResult]{
		scenario: scenarioPreviewModal,
		script:   previewModalStepJS,
		steps: []string{
			"open", "narrow-open", "tooltip", "show-titles", "partial", "row-skip", "narrow", "close",
			"brainstorm-open", "brainstorm-space", "brainstorm-enter", "brainstorm-save-all", "brainstorm-cancel",
			"brainstorm-open-compact", "brainstorm-save-all-compact", "brainstorm-cancel",
			"brainstorm-open-compact", "brainstorm-apply",
			"brainstorm-open-degraded", "close", "brainstorm-open-degraded-compact",
			"close", "open", "rename-open", "rename-escape", "rename-open", "rename-merge", "rename-compact",
		},
		cleanup:    "close",
		filePrefix: "preview-modal",
		width:      win.orDefault(previewWideWidth, previewWideHeight).w,
		height:     win.orDefault(previewWideWidth, previewWideHeight).h,
		status:     func(r previewProbeResult) (bool, string) { return r.OK, r.Error },
		evaluate:   evalPreviewChecks,
		rect:       func(r previewProbeResult) *shotRect { return r.Rect },
		beforeStep: func(ctx context.Context, c *MarionetteClient, step string) error {
			switch step {
			case "open":
				size := win.orDefault(previewWideWidth, previewWideHeight)
				if err := resizeWindow(ctx, c, size.w, size.h); err != nil {
					return err
				}
				var method string
				return movePointer(ctx, c, 4, 4, &method)
			case "narrow", "narrow-open", "brainstorm-open-compact", "brainstorm-open-degraded-compact":
				return resizeWindow(ctx, c, previewSlimWidth, previewSlimHeight)
			case "tooltip", "brainstorm-open", "brainstorm-open-degraded":
				size := win.orDefault(previewWideWidth, previewWideHeight)
				return resizeWindow(ctx, c, size.w, size.h)
			case "rename-escape":
				return pressPreviewKey(ctx, c, "\uE00C")
			case "rename-merge":
				return pressPreviewKey(ctx, c, "\uE007")
			case "rename-compact":
				return resizeWindow(ctx, c, previewSlimWidth, previewSlimHeight)
			case "brainstorm-space":
				return pressPreviewKey(ctx, c, " ")
			case "brainstorm-enter":
				return pressPreviewKey(ctx, c, "\uE007")
			default:
				return nil
			}
		},
	})
}

// pressPreviewKey exercises Gecko's default button activation from focus.
func pressPreviewKey(ctx context.Context, c *MarionetteClient, key string) error {
	return c.PerformActions(ctx, []any{map[string]any{
		"type": "key", "id": "preview-keyboard", "actions": []any{
			map[string]any{"type": "keyDown", "value": key},
			map[string]any{"type": "keyUp", "value": key},
		},
	}})
}

// windowSize is a "WxH" window override (the zero value means "use the scenario default").
// It implements flag.Value so `--window 1366x768` parses directly into cliConfig.
type windowSize struct{ w, h int }

func (s *windowSize) String() string {
	if s == nil || s.w == 0 {
		return ""
	}
	return fmt.Sprintf("%dx%d", s.w, s.h)
}

// Set parses "WxH", rejecting non-positive or malformed values.
func (s *windowSize) Set(v string) error {
	var w, h int
	if n, err := fmt.Sscanf(v, "%dx%d", &w, &h); err != nil || n != 2 || w <= 0 || h <= 0 {
		return fmt.Errorf("invalid window size %q (want WxH, e.g. 1366x768)", v)
	}
	s.w, s.h = w, h
	return nil
}

// orDefault returns the override when set, else the given scenario default.
func (s windowSize) orDefault(w, h int) windowSize {
	if s.w > 0 {
		return s
	}
	return windowSize{w: w, h: h}
}
