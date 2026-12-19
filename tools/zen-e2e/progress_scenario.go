package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	progressHoldDur            = 1500 * time.Millisecond
	progressRectTolPx          = 0.5
	progressCenterTolPx        = 0.5
	progressTrackGapMinPx      = 0.0
	progressTrackGapMaxPx      = 4.0
	progressWidthTolPct        = 0.08
	progressRingTol            = 2.0
	progressRingIndetOffset    = 72.0
	progressDefaultColor       = "#7aa2f7"
	progressStateIndeterminate = "indeterminate"
	progressStateDeterminate   = "determinate"
	stopHoverColorNormalized   = "rgb(224,108,117)"
)

var progressStyleOrder = []string{"shimmer", "solid", "ring"}

// applyProgressStateJS dynamically imports the mod's real browser-ui.mjs module in chrome
// scope and calls setWandProgressState against the owning workspace element.
const applyProgressStateJS = `
const [modID, state] = arguments;
return (async () => {
  const sep = document.querySelector(".pinned-tabs-container-separator");
  const btn = sep ? sep.querySelector("#tab-wand-button") : null;
  if (!btn) return { ok: false, error: "missing #tab-wand-button" };
  const ws = btn.closest("zen-workspace, [zen-workspace-id], .zen-workspace") || document;
  const url = "chrome://sine/content/" + modID + "/modules/browser-ui.mjs";
  const mod = await import(url);
  if (typeof mod.setWandProgressState !== "function") {
    return { ok: false, error: "setWandProgressState missing from " + url };
  }
  mod.setWandProgressState(ws, state);
  return { ok: true };
})();
`

func rectStable(a, b domRect, tol float64) bool {
	return math.Abs(a.X-b.X) <= tol &&
		math.Abs(a.Y-b.Y) <= tol &&
		math.Abs(a.Width-b.Width) <= tol &&
		math.Abs(a.Height-b.Height) <= tol
}

func isTransparentColor(cssColor string) bool {
	c := strings.TrimSpace(strings.ToLower(cssColor))
	return c == "transparent" || c == "rgba(0, 0, 0, 0)" || c == "rgb(0 0 0 / 0)"
}

func normalizeCSSColor(cssColor string) string {
	return strings.ReplaceAll(strings.ToLower(strings.TrimSpace(cssColor)), " ", "")
}

func isStopHoverColor(cssColor string) bool {
	return normalizeCSSColor(cssColor) == stopHoverColorNormalized
}

func isRingArcOffsetValue(s wandState, wantOffset, tol float64) bool {
	if s.RingArcOffset == nil {
		return false
	}
	return math.Abs(*s.RingArcOffset-wantOffset) <= tol
}

func parsePxWidth(val string) (float64, bool) {
	s := strings.TrimSpace(strings.ToLower(val))
	if !strings.HasSuffix(s, "px") {
		return 0, false
	}
	n, err := strconv.ParseFloat(strings.TrimSuffix(s, "px"), 64)
	if err != nil || math.IsNaN(n) || math.IsInf(n, 0) {
		return 0, false
	}
	return n, true
}

func isSeparatorProgressWidth(s wandState, wantRatio, tolRatio float64) bool {
	w, ok := parsePxWidth(s.SeparatorAfterWidth)
	refWidth := s.SeparatorLineRect.Width
	if refWidth <= 0 {
		refWidth = s.SeparatorRect.Width
	}
	if !ok || refWidth <= 0 {
		return false
	}
	gotRatio := w / refWidth
	return math.Abs(gotRatio-wantRatio) <= tolRatio
}

func isRingArcOffsetForRatio(s wandState, wantRatio, tol float64) bool {
	return isRingArcOffsetValue(s, 100.0*(1.0-wantRatio), tol)
}

func rectCenter(r domRect) (float64, float64) {
	return r.X + r.Width*0.5, r.Y + r.Height*0.5
}

func ringStopCenterDelta(s wandState) (float64, float64, bool) {
	if s.RingRect.Width <= 0 || s.RingRect.Height <= 0 || s.StopRect.Width <= 0 || s.StopRect.Height <= 0 {
		return 0, 0, false
	}
	rcx, rcy := rectCenter(s.RingRect)
	scx, scy := rectCenter(s.StopRect)
	return rcx - scx, rcy - scy, true
}

// isRingStopCentered verifies the stop icon square and progress ring share the
// same center within progressCenterTolPx on both axes (valid even while rotating).
func isRingStopCentered(s wandState) bool {
	dx, dy, ok := ringStopCenterDelta(s)
	return ok && math.Abs(dx) <= progressCenterTolPx && math.Abs(dy) <= progressCenterTolPx
}

func trackWandGap(s wandState) (float64, bool) {
	if s.SeparatorLineRect.Width <= 0 {
		return 0, false
	}
	wandLeft := s.WandIconRect.X
	hasWand := s.WandIconRect.Width > 0 && s.WandDisplay != "none"
	if !hasWand {
		if s.BoxRect.Width <= 0 {
			return 0, false
		}
		wandLeft = s.BoxRect.X
	}
	trackRight := s.SeparatorLineRect.X + s.SeparatorLineRect.Width
	return wandLeft - trackRight, true
}

// isTrackFlushWithWand verifies the active separator track ends within
// [0, 4]px before the wand icon's left edge (or .toolbarbutton-box when hidden).
func isTrackFlushWithWand(s wandState) bool {
	gap, ok := trackWandGap(s)
	return ok && gap >= progressTrackGapMinPx && gap <= progressTrackGapMaxPx
}

func formatGeomSummary(s wandState, style string) string {
	if style == "ring" {
		dx, dy, ok := ringStopCenterDelta(s)
		if !ok {
			return fmt.Sprintf("ringCenterDelta=missing(ring=%.1fx%.1f stop=%.1fx%.1f)",
				s.RingRect.Width, s.RingRect.Height, s.StopRect.Width, s.StopRect.Height)
		}
		return fmt.Sprintf("ringCenterDelta=(%.2f,%.2f)px", dx, dy)
	}
	gap, ok := trackWandGap(s)
	if !ok {
		return "trackGap=missing"
	}
	return fmt.Sprintf("trackGap=%.2fpx sepLine=%.1f..%.1f wandX=%.1f boxX=%.1f",
		gap, s.SeparatorLineRect.X, s.SeparatorLineRect.X+s.SeparatorLineRect.Width, s.WandIconRect.X, s.BoxRect.X)
}

func ringColorsMatchButton(s wandState) bool {
	btn := normalizeCSSColor(s.ButtonColor)
	return btn != "" &&
		normalizeCSSColor(s.StopColor) == btn &&
		normalizeCSSColor(s.RingArcStroke) == btn
}

func hasActiveRingChrome(s wandState) bool {
	return s.WandDisplay == "none" &&
		hasVisibleStop(s) &&
		hasVisibleRing(s) &&
		isRingStopCentered(s) &&
		isTransparentColor(s.ButtonBackgroundColor) &&
		ringColorsMatchButton(s)
}

func matchesIndeterminateStyle(s wandState, style string) bool {
	if s.ProgressState != progressStateIndeterminate || !strings.EqualFold(s.ProgressColor, progressDefaultColor) {
		return false
	}
	if style == "ring" {
		return hasActiveRingChrome(s) &&
			slices.Contains(s.RingAnimations, "zao-spin") &&
			isRingArcOffsetValue(s, progressRingIndetOffset, progressRingTol)
	}
	wantSepAnim := "zao-progress-shimmer"
	if style == "solid" {
		wantSepAnim = "zao-progress-solid-slide"
	}
	return s.isFullOpacity() &&
		isTrackFlushWithWand(s) &&
		slices.Contains(s.SeparatorAnimations, wantSepAnim) &&
		len(s.Animations) > 0
}

func matchesDeterminateStyle(s wandState, style string) bool {
	if s.ProgressState != progressStateDeterminate ||
		s.ProgressPct != "60%" ||
		!strings.EqualFold(s.ProgressColor, progressDefaultColor) {
		return false
	}
	if style == "ring" {
		return hasActiveRingChrome(s) &&
			isRingArcOffsetForRatio(s, 0.6, progressRingTol)
	}
	hasSheen := slices.Contains(s.SeparatorAnimations, "zao-progress-sheen")
	sheenOK := (style == "shimmer" && hasSheen) || (style == "solid" && !hasSheen)
	return s.isFullOpacity() &&
		isTrackFlushWithWand(s) &&
		isSeparatorProgressWidth(s, 0.6, progressWidthTolPct) &&
		sheenOK
}

func matchesHoverStop(s wandState, style string) bool {
	if !s.Hovered || !hasVisibleStop(s) || s.WandDisplay != "none" || !isStopHoverColor(s.StopColor) {
		return false
	}
	if style == "ring" {
		return isTransparentColor(s.ButtonBackgroundColor) && isRingStopCentered(s)
	}
	return true
}

func makeIdleCheckPhase(
	ctx context.Context,
	c *MarionetteClient,
	env *scenarioEnv,
	prefix string,
	label string,
	hold time.Duration,
	setState func(map[string]any) error,
) wandPhase {
	return wandPhase{
		label:     label,
		assertion: prefix + label,
		hold:      hold,
		setup: func(_ wandState) error {
			if err := setState(nil); err != nil {
				return err
			}
			return movePointer(ctx, c, env.safeX, env.safeY, &env.hoverMethod)
		},
		match: func(s wandState) bool {
			return isProgressIdle(s) && s.BackgroundSize == expectedSeparatorBackgroundSize(s.ShowClearTabsPref)
		},
		detail: func(s wandState, _ string) string {
			return fmt.Sprintf("opacity=%s style=%q stop=%q ring=%q bgSize=%q", s.opacityString(), s.ProgressStyle, s.StopDisplay, s.RingDisplay, s.BackgroundSize)
		},
	}
}

func hasVisibleStop(s wandState) bool {
	return s.StopDisplay != "" &&
		s.StopDisplay != "none" &&
		s.StopOpacity != nil &&
		*s.StopOpacity >= hoverButtonMin
}

func hasVisibleRing(s wandState) bool {
	return s.RingDisplay != "" &&
		s.RingDisplay != "none" &&
		s.RingOpacity != nil &&
		*s.RingOpacity >= hoverButtonMin
}

func isProgressIdle(s wandState) bool {
	return s.isIdleOpacity() &&
		s.ProgressStyle == "" &&
		s.ProgressState == "" &&
		s.ProgressPct == "" &&
		s.ProgressRatio == "" &&
		s.ProgressColor == "" &&
		(s.StopDisplay == "" || s.StopDisplay == "none") &&
		(s.RingDisplay == "" || s.RingDisplay == "none")
}

func applyProgressState(ctx context.Context, c *MarionetteClient, modID string, state map[string]any) error {
	raw, err := c.ExecuteScript(ctx, applyProgressStateJS, []any{modID, state})
	if err != nil {
		return fmt.Errorf("apply progress state: %w", err)
	}
	var resp struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return fmt.Errorf("decode apply progress state: %w", err)
	}
	if !resp.OK {
		return fmt.Errorf("apply progress state failed: %s", resp.Error)
	}
	return nil
}

func formatRingOffset(offset *float64) string {
	if offset == nil {
		return "nil"
	}
	return fmt.Sprintf("%.1f", *offset)
}

func makeProgressStateSetup(
	ctx context.Context,
	c *MarionetteClient,
	env *scenarioEnv,
	setState func(map[string]any) error,
	state map[string]any,
) func(wandState) error {
	return func(_ wandState) error {
		if err := setState(state); err != nil {
			return err
		}
		return movePointer(ctx, c, env.safeX, env.safeY, &env.hoverMethod)
	}
}

// buildProgressPhases defines the five verification phases run for each progress style.
func buildProgressPhases(
	ctx context.Context,
	c *MarionetteClient,
	env *scenarioEnv,
	modID string,
	style string,
	baselineRect *domRect,
) []wandPhase {
	prefix := style + "_"
	setState := func(state map[string]any) error {
		return applyProgressState(ctx, c, modID, state)
	}
	return []wandPhase{
		makeIdleCheckPhase(ctx, c, env, prefix, "idle", idleHoldDur, setState),
		{
			label:     progressStateIndeterminate,
			assertion: prefix + progressStateIndeterminate,
			hold:      progressHoldDur,
			setup: makeProgressStateSetup(ctx, c, env, setState, map[string]any{
				"active":                   true,
				"style":                    style,
				"color":                    progressDefaultColor,
				progressStateIndeterminate: true,
				"tooltip":                  "Organizing tabs (" + style + ")...",
			}),
			match: func(s wandState) bool {
				return rectStable(*baselineRect, s.ButtonRect, progressRectTolPx) && matchesIndeterminateStyle(s, style)
			},
			detail: func(s wandState, _ string) string {
				return fmt.Sprintf("state=%q color=%q wand=%s wandDisplay=%q %s sepAnims=%v ringAnims=%v wandAnims=%v arcOffset=%s stop=%q ring=%q btnColor=%q stopColor=%q arcStroke=%q bg=%q rect=%.1fx%.1f@(%.1f,%.1f)(base %.1fx%.1f@(%.1f,%.1f))",
					s.ProgressState, s.ProgressColor, s.opacityString(), s.WandDisplay, formatGeomSummary(s, style), s.SeparatorAnimations, s.RingAnimations, s.Animations, formatRingOffset(s.RingArcOffset), s.StopDisplay, s.RingDisplay, s.ButtonColor, s.StopColor, s.RingArcStroke, s.ButtonBackgroundColor,
					s.ButtonRect.Width, s.ButtonRect.Height, s.ButtonRect.X, s.ButtonRect.Y,
					baselineRect.Width, baselineRect.Height, baselineRect.X, baselineRect.Y)
			},
		},
		{
			label:     "determinate-60",
			assertion: prefix + "determinate_60",
			hold:      progressHoldDur,
			setup: makeProgressStateSetup(ctx, c, env, setState, map[string]any{
				"active":                   true,
				"style":                    style,
				"color":                    progressDefaultColor,
				progressStateIndeterminate: false,
				"ratio":                    0.6,
				"tooltip":                  "Organizing tabs (60%)...",
			}),
			match: func(s wandState) bool {
				return rectStable(*baselineRect, s.ButtonRect, progressRectTolPx) && matchesDeterminateStyle(s, style)
			},
			detail: func(s wandState, _ string) string {
				return fmt.Sprintf("state=%q color=%q pct=%q afterW=%q sepW=%.1f %s sepAnims=%v arcOffset=%s btnColor=%q stopColor=%q arcStroke=%q bg=%q wand=%s wandDisplay=%q",
					s.ProgressState, s.ProgressColor, s.ProgressPct, s.SeparatorAfterWidth, s.SeparatorRect.Width, formatGeomSummary(s, style), s.SeparatorAnimations, formatRingOffset(s.RingArcOffset), s.ButtonColor, s.StopColor, s.RingArcStroke, s.ButtonBackgroundColor, s.opacityString(), s.WandDisplay)
			},
		},
		{
			label:     "hover-stop",
			assertion: prefix + "hover_stop",
			hold:      phaseHoldDur,
			setup: func(st wandState) error {
				return hoverButtonCenter(ctx, c, st, &env.hoverMethod)
			},
			match: func(s wandState) bool {
				return rectStable(*baselineRect, s.ButtonRect, progressRectTolPx) && matchesHoverStop(s, style)
			},
			detail: func(s wandState, method string) string {
				stopOp := "nil"
				if s.StopOpacity != nil {
					stopOp = fmt.Sprintf("%.3f", *s.StopOpacity)
				}
				return fmt.Sprintf("hovered=%v wandDisplay=%q stop=%q stopOpacity=%s stopColor=%q %s bg=%q method=%s",
					s.Hovered, s.WandDisplay, s.StopDisplay, stopOp, s.StopColor, formatGeomSummary(s, style), s.ButtonBackgroundColor, method)
			},
		},
		makeIdleCheckPhase(ctx, c, env, prefix, "settle", phaseHoldDur, setState),
	}
}

// runProgressStyles exercises shimmer, solid, and ring progress indicators in live Zen,
// recording one MP4 and keyframe sheet per style inside outDir.
func runProgressStyles(ctx context.Context, c *MarionetteClient, profile *Profile, outDir string) (report *ScenarioReport, runErr error) {
	report = &ScenarioReport{
		Scenario: scenarioProgressStyles,
	}
	env, finish, err := beginScenario(ctx, c, profile, report, outDir)
	if err != nil {
		return report, err
	}
	defer finish(&runErr)

	baselineRect := env.state.ButtonRect
	st := env.state
	for _, style := range progressStyleOrder {
		videoPath := filepath.Join(outDir, fmt.Sprintf("progress-%s.mp4", style))
		sheetPath := filepath.Join(outDir, fmt.Sprintf("progress-%s-keyframes.png", style))
		framesDir := filepath.Join(outDir, fmt.Sprintf("frames-progress-%s", style))

		frames, durMs, recErr := recordClip(ctx, c, framesDir, videoPath, sheetPath, func() error {
			phases := buildProgressPhases(ctx, c, env, profile.ModID, style, &baselineRect)
			for _, p := range phases {
				var pErr error
				st, pErr = observePhase(ctx, c, report, p, st, &env.hoverMethod, env.saveFailureShot)
				if pErr != nil {
					return pErr
				}
				// Re-anchor baseline once after the first style's idle settles so Zen's
				// async tab-open layout shift does not masquerade as a progress-style resize.
				if style == progressStyleOrder[0] && p.label == "idle" {
					baselineRect = st.ButtonRect
				}
			}
			return nil
		})
		report.FrameCount += frames
		report.DurationMs += durMs
		report.VideoPath = videoPath
		report.SheetPath = sheetPath
		report.Clips = append(report.Clips, ClipReport{
			Label:      style,
			FrameCount: frames,
			DurationMs: durMs,
			VideoPath:  videoPath,
			SheetPath:  sheetPath,
		})
		if recErr != nil {
			report.HoverMethod = env.hoverMethod
			return report, fmt.Errorf("style %s: %w", style, recErr)
		}
	}
	report.HoverMethod = env.hoverMethod
	return report, nil
}
