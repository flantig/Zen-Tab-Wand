package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

//go:embed js/wand_state.js
var inspectWandStateJS string

//go:embed js/mouse_event.js
var sendSyntheticMouseMoveJS string

const openLocalTabsJS = `
const urls = [
  "data:text/html,<title>One</title><h1>Tab One</h1>",
  "data:text/html,<title>Two</title><h1>Tab Two</h1>",
  "data:text/html,<title>Three</title><h1>Tab Three</h1>",
];
for (const url of urls) {
  gBrowser.addTab(url, { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });
}
return gBrowser.tabs.length;
`

const setThinkingClassJS = `
const [enabled] = arguments;
const btn = document.querySelector(".pinned-tabs-container-separator #tab-wand-button");
if (!btn) return false;
btn.classList.toggle("zao-thinking", Boolean(enabled));
return btn.classList.contains("zao-thinking");
`

const (
	idleOpacityMax     = 0.05
	hoverToolboxMin    = 0.35
	hoverToolboxMax    = 0.65
	hoverButtonMin     = 0.95
	safeAreaOffsetPx   = 240.0
	hoverAvoidMarginPx = 20.0
	startupTimeout     = 20 * time.Second
	initialIdleTimeout = 2 * time.Second
	pollTimeout        = 1 * time.Second
	idleHoldDur        = 300 * time.Millisecond
	phaseHoldDur       = 250 * time.Millisecond
	pulseHoldDur       = 1300 * time.Millisecond
)

// AssertionResult records the outcome and diagnostic detail for one scenario check.
type AssertionResult struct {
	Name   string
	Passed bool
	Detail string
}

// ClipReport records capture metrics and output paths for one recorded clip.
type ClipReport struct {
	Label      string
	FrameCount int
	DurationMs float64
	VideoPath  string
	SheetPath  string
}

// ScenarioReport summarizes assertions, capture metrics, and artifact paths from a run.
type ScenarioReport struct {
	Scenario          string
	Assertions        []AssertionResult
	FrameCount        int
	DurationMs        float64
	HoverMethod       string
	VideoPath         string
	SheetPath         string
	Clips             []ClipReport
	FailureScreenshot string
	SineChromeCSS     string
}

// AllPassed reports true only when at least one assertion ran and every assertion succeeded.
func (r *ScenarioReport) AllPassed() bool {
	if len(r.Assertions) == 0 {
		return false
	}
	for _, a := range r.Assertions {
		if !a.Passed {
			return false
		}
	}
	return true
}

// record appends a single named assertion outcome and detail string to the report.
func (r *ScenarioReport) record(name string, passed bool, detail string) {
	r.Assertions = append(r.Assertions, AssertionResult{
		Name:   name,
		Passed: passed,
		Detail: detail,
	})
}

type domRect struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

func (r domRect) contains(x, y, margin float64) bool {
	return x >= r.X-margin && x <= r.X+r.Width+margin &&
		y >= r.Y-margin && y <= r.Y+r.Height+margin
}

type wandState struct {
	Ready                 bool     `json:"ready"`
	HasGBrowser           bool     `json:"hasGBrowser"`
	HasWorkspaces         bool     `json:"hasWorkspaces"`
	HasSeparator          bool     `json:"hasSeparator"`
	HasButton             bool     `json:"hasButton"`
	HasSVG                bool     `json:"hasSVG"`
	Opacity               *float64 `json:"opacity"`
	BackgroundSize        string   `json:"backgroundSize"`
	ImplicitHover         string   `json:"implicitHover"`
	Animations            []string `json:"animations"`
	ToolboxRect           domRect  `json:"toolboxRect"`
	ButtonRect            domRect  `json:"buttonRect"`
	BoxRect               domRect  `json:"boxRect"`
	WandIconRect          domRect  `json:"wandIconRect"`
	StopRect              domRect  `json:"stopRect"`
	RingRect              domRect  `json:"ringRect"`
	SeparatorRect         domRect  `json:"separatorRect"`
	SeparatorLineRect     domRect  `json:"separatorLineRect"`
	ReadyState            string   `json:"readyState"`
	WindowWidth           float64  `json:"windowWidth"`
	WindowHeight          float64  `json:"windowHeight"`
	ShowClearTabsPref     bool     `json:"showClearTabsPref"`
	AllowUnsafeJSPref     bool     `json:"allowUnsafeJSPref"`
	ModsDisableAllPref    bool     `json:"modsDisableAllPref"`
	ProgressStyle         string   `json:"progressStyle"`
	ProgressState         string   `json:"progressState"`
	ProgressPct           string   `json:"progressPct"`
	ProgressRatio         string   `json:"progressRatio"`
	ProgressColor         string   `json:"progressColor"`
	Hovered               bool     `json:"hovered"`
	ButtonColor           string   `json:"buttonColor"`
	ButtonBackgroundColor string   `json:"buttonBackgroundColor"`
	WandDisplay           string   `json:"wandDisplay"`
	StopDisplay           string   `json:"stopDisplay"`
	StopOpacity           *float64 `json:"stopOpacity"`
	StopColor             string   `json:"stopColor"`
	RingDisplay           string   `json:"ringDisplay"`
	RingOpacity           *float64 `json:"ringOpacity"`
	RingArcStroke         string   `json:"ringArcStroke"`
	RingArcOffset         *float64 `json:"ringArcOffset"`
	RingAnimations        []string `json:"ringAnimations"`
	SeparatorAnimations   []string `json:"separatorAnimations"`
	SeparatorAfterContent string   `json:"separatorAfterContent"`
	SeparatorAfterWidth   string   `json:"separatorAfterWidth"`
}

func (s wandState) validOpacity() (float64, bool) {
	if !s.Ready || !s.HasSVG || s.Opacity == nil {
		return 0, false
	}
	return *s.Opacity, true
}

func (s wandState) isIdleOpacity() bool {
	op, ok := s.validOpacity()
	return ok && op <= idleOpacityMax
}

func (s wandState) isHalfOpacity() bool {
	op, ok := s.validOpacity()
	return ok && op >= hoverToolboxMin && op <= hoverToolboxMax
}

func (s wandState) isFullOpacity() bool {
	op, ok := s.validOpacity()
	return ok && op >= hoverButtonMin
}

func (s wandState) hasPositiveOpacity() bool {
	op, ok := s.validOpacity()
	return ok && op > 0
}

func (s wandState) opacityString() string {
	if s.Opacity == nil {
		return "nil"
	}
	return fmt.Sprintf("%.3f", *s.Opacity)
}

type wandPhase struct {
	label     string
	assertion string
	hold      time.Duration
	setup     func(st wandState) error
	match     func(s wandState) bool
	detail    func(s wandState, hoverMethod string) string
}

type scenarioEnv struct {
	state           wandState
	safeX           float64
	safeY           float64
	hoverMethod     string
	saveFailureShot func()
}

// newFailureShotSaver returns an idempotent callback that captures failure.png once per scenario.
func newFailureShotSaver(c *MarionetteClient, report *ScenarioReport, outDir string) func() {
	saved := false
	return func() {
		if saved {
			return
		}
		shotCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		pngBytes, err := c.TakeScreenshot(shotCtx, false)
		if err != nil {
			return
		}
		shotPath := filepath.Join(outDir, "failure.png")
		if writeErr := os.WriteFile(shotPath, pngBytes, 0o644); writeErr == nil {
			report.FailureScreenshot = shotPath
			saved = true
		}
	}
}

// prepareBrowserForScenario waits for mod initialization, opens local tabs, parks the
// pointer in content space, and confirms the initial idle opacity before recording begins.
func prepareBrowserForScenario(ctx context.Context, c *MarionetteClient, profile *Profile, report *ScenarioReport, outDir string) (*scenarioEnv, error) {
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return nil, fmt.Errorf("create out dir: %w", err)
	}
	saveFailureShot := newFailureShotSaver(c, report, outDir)

	st, err := pollWandState(ctx, c, startupTimeout, func(s wandState) bool {
		return s.Ready && s.ButtonRect.Width > 0 && s.ToolboxRect.Width > 0
	})
	report.SineChromeCSS = readFileOrEmpty(filepath.Join(profile.Dir, chromeDirName, sineModsDirName, "chrome.css"))
	if err != nil || !st.Ready {
		diag := formatStartupDiagnostics(profile, st, report.SineChromeCSS)
		if err != nil {
			return nil, fmt.Errorf("wand button did not initialize: %w\n%s", err, diag)
		}
		return nil, fmt.Errorf("wand button did not initialize: ready=false\n%s", diag)
	}

	if _, err := c.ExecuteScript(ctx, openLocalTabsJS, nil); err != nil {
		return nil, fmt.Errorf("open local tabs: %w", err)
	}

	safeX := neutralHoverX(st.ToolboxRect, st.WindowWidth)
	safeY := max(st.ToolboxRect.Y+st.ToolboxRect.Height*0.5, 300)
	hoverMethod := "performActions"
	if err := movePointer(ctx, c, safeX, safeY, &hoverMethod); err != nil {
		return nil, fmt.Errorf("move pointer to safe area: %w", err)
	}
	st, err = pollWandState(ctx, c, initialIdleTimeout, wandState.isIdleOpacity)
	if err != nil {
		return nil, fmt.Errorf("wait initial idle state: %w", err)
	}
	return &scenarioEnv{
		state:           st,
		safeX:           safeX,
		safeY:           safeY,
		hoverMethod:     hoverMethod,
		saveFailureShot: saveFailureShot,
	}, nil
}

// recordClip runs fn while recording #navigator-toolbox into framesDir, then assembles
// videoPath and sheetPath and returns the captured frame count and duration in milliseconds.
func recordClip(
	ctx context.Context,
	c *MarionetteClient,
	framesDir string,
	videoPath string,
	sheetPath string,
	fn func() error,
) (int, float64, error) {
	_ = os.RemoveAll(framesDir)
	if err := StartRecorder(ctx, c, "#navigator-toolbox", framesDir, "#1f1f23"); err != nil {
		return 0, 0, err
	}
	recorderRunning := true
	defer func() {
		if recorderRunning {
			stopCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			_, _ = StopRecorder(stopCtx, c)
		}
	}()

	runErr := fn()
	rec, stopErr := StopRecorder(ctx, c)
	recorderRunning = false

	var frameCount int
	var durationMs float64
	if rec != nil && len(rec.Frames) > 0 {
		frameCount = len(rec.Frames)
		durationMs = rec.Frames[len(rec.Frames)-1].TMs - rec.Frames[0].TMs
		if runErr == nil {
			if err := AssembleMP4(ctx, rec.Frames, videoPath); err != nil {
				return frameCount, durationMs, errors.Join(stopErr, err)
			}
			if err := BuildContactSheet(ctx, rec.Frames, sheetPath); err != nil {
				return frameCount, durationMs, errors.Join(stopErr, err)
			}
		}
	}
	if runErr != nil {
		return frameCount, durationMs, errors.Join(runErr, stopErr)
	}
	if stopErr != nil {
		return frameCount, durationMs, stopErr
	}
	if frameCount == 0 {
		return 0, 0, fmt.Errorf("recorder captured zero frames")
	}
	return frameCount, durationMs, nil
}

// beginScenario prepares the browser, ensures failure.png is saved on init errors,
// and returns a finish callback for deferring failure capture on later errors or failed assertions.
func beginScenario(
	ctx context.Context,
	c *MarionetteClient,
	profile *Profile,
	report *ScenarioReport,
	outDir string,
) (*scenarioEnv, func(*error), error) {
	env, err := prepareBrowserForScenario(ctx, c, profile, report, outDir)
	if err != nil {
		if saveErr := os.MkdirAll(outDir, 0o755); saveErr == nil {
			newFailureShotSaver(c, report, outDir)()
		}
		return nil, nil, err
	}
	finish := func(runErr *error) {
		if (runErr != nil && *runErr != nil) || !report.AllPassed() {
			env.saveFailureShot()
		}
	}
	return env, finish, nil
}

// hoverButtonCenter moves the pointer to the center of the wand button rect.
func hoverButtonCenter(ctx context.Context, c *MarionetteClient, st wandState, hoverMethod *string) error {
	bx := st.ButtonRect.X + st.ButtonRect.Width*0.5
	by := st.ButtonRect.Y + st.ButtonRect.Height*0.5
	return movePointer(ctx, c, bx, by, hoverMethod)
}

// runWandFade drives the Zen Tab Wand through idle, toolbox hover, button hover, thinking pulse,
// and settle states while recording frames and asserting expected opacity and animation states.
// Captures failure.png immediately on the first failing assertion or early error return.
func runWandFade(ctx context.Context, c *MarionetteClient, profile *Profile, outDir string) (report *ScenarioReport, runErr error) {
	report = &ScenarioReport{
		Scenario:  scenarioWandFade,
		VideoPath: filepath.Join(outDir, "wand-fade.mp4"),
		SheetPath: filepath.Join(outDir, "wand-fade-keyframes.png"),
	}
	env, finish, err := beginScenario(ctx, c, profile, report, outDir)
	if err != nil {
		return report, err
	}
	defer finish(&runErr)

	st := env.state
	framesDir := filepath.Join(outDir, "frames-wand-fade")
	frames, durMs, recErr := recordClip(ctx, c, framesDir, report.VideoPath, report.SheetPath, func() error {
		phases := buildWandPhases(ctx, c, env.safeX, env.safeY, &env.hoverMethod)
		for _, p := range phases {
			var pErr error
			st, pErr = observePhase(ctx, c, report, p, st, &env.hoverMethod, env.saveFailureShot)
			if pErr != nil {
				return pErr
			}
			if p.label == "idle" {
				wantBG := expectedSeparatorBackgroundSize(st.ShowClearTabsPref)
				bgOK := st.BackgroundSize == wantBG
				report.record("separator_background_size", bgOK, fmt.Sprintf("background-size=%q (want %q, showClearTabs=%v)", st.BackgroundSize, wantBG, st.ShowClearTabsPref))
				if !bgOK {
					env.saveFailureShot()
				}
			}
		}
		return nil
	})
	report.HoverMethod = env.hoverMethod
	report.FrameCount = frames
	report.DurationMs = durMs
	return report, recErr
}

// buildWandPhases defines the ordered visual states exercised by the wand-fade scenario.
func buildWandPhases(ctx context.Context, c *MarionetteClient, safeX, safeY float64, hoverMethod *string) []wandPhase {
	return []wandPhase{
		{
			label:     "idle",
			assertion: "idle_opacity_zero",
			hold:      idleHoldDur,
			match:     wandState.isIdleOpacity,
			detail: func(s wandState, _ string) string {
				return fmt.Sprintf("opacity=%s ready=%v hasSVG=%v (want <= %.2f)", s.opacityString(), s.Ready, s.HasSVG, idleOpacityMax)
			},
		},
		{
			label:     "hover-toolbox",
			assertion: "hover_toolbox_opacity_half",
			hold:      phaseHoldDur,
			setup: func(st wandState) error {
				tx, ty := toolboxHoverPoint(st.ToolboxRect, st.ButtonRect)
				return movePointer(ctx, c, tx, ty, hoverMethod)
			},
			match: wandState.isHalfOpacity,
			detail: func(s wandState, method string) string {
				return fmt.Sprintf("opacity=%s implicitHover=%q method=%s (want %.2f..%.2f)", s.opacityString(), s.ImplicitHover, method, hoverToolboxMin, hoverToolboxMax)
			},
		},
		{
			label:     "hover-button",
			assertion: "hover_button_opacity_full",
			hold:      phaseHoldDur,
			setup: func(st wandState) error {
				return hoverButtonCenter(ctx, c, st, hoverMethod)
			},
			match: wandState.isFullOpacity,
			detail: func(s wandState, method string) string {
				return fmt.Sprintf("opacity=%s method=%s (want >= %.2f)", s.opacityString(), method, hoverButtonMin)
			},
		},
		{
			label:     "thinking",
			assertion: "thinking_pulse_active",
			hold:      pulseHoldDur,
			setup: func(_ wandState) error {
				if _, err := c.ExecuteScript(ctx, setThinkingClassJS, []any{true}); err != nil {
					return err
				}
				return movePointer(ctx, c, safeX, safeY, hoverMethod)
			},
			match: func(s wandState) bool {
				return slices.Contains(s.Animations, "zao-thinking-pulse") && s.hasPositiveOpacity()
			},
			detail: func(s wandState, _ string) string {
				return fmt.Sprintf("opacity=%s animations=%v (want zao-thinking-pulse and opacity > 0)", s.opacityString(), s.Animations)
			},
		},
		{
			label:     "settle",
			assertion: "settle_idle_opacity_zero",
			hold:      phaseHoldDur,
			setup: func(_ wandState) error {
				_, err := c.ExecuteScript(ctx, setThinkingClassJS, []any{false})
				return err
			},
			match: wandState.isIdleOpacity,
			detail: func(s wandState, _ string) string {
				return fmt.Sprintf("opacity=%s ready=%v hasSVG=%v (want <= %.2f)", s.opacityString(), s.Ready, s.HasSVG, idleOpacityMax)
			},
		},
	}
}

// observePhase marks the recorder, runs phase setup, polls until match or pollTimeout, holds to
// capture animation frames, re-reads settled state, and records the assertion immediately.
func observePhase(
	ctx context.Context,
	c *MarionetteClient,
	report *ScenarioReport,
	p wandPhase,
	current wandState,
	hoverMethod *string,
	onFail func(),
) (wandState, error) {
	if err := MarkRecorder(ctx, c, p.label); err != nil {
		return current, err
	}
	if p.setup != nil {
		if err := p.setup(current); err != nil {
			return current, err
		}
	}
	st, err := pollWandState(ctx, c, pollTimeout, p.match)
	if err != nil && !errors.Is(err, errPollTimeout) {
		return st, err
	}
	sleepWithContext(ctx, p.hold, nil)
	if err := ctx.Err(); err != nil {
		return st, err
	}
	if settled, err := readWandState(ctx, c); err == nil {
		st = settled
	} else if ctxErr := ctx.Err(); ctxErr != nil {
		return st, ctxErr
	}
	passed := p.match(st)
	report.record(p.assertion, passed, p.detail(st, *hoverMethod))
	if !passed {
		onFail()
	}
	return st, nil
}

// expectedSeparatorBackgroundSize returns the CSS background-size expected for
// #tab-wand-button based on zen.view.show-clear-tabs-button (see userChrome.css).
func expectedSeparatorBackgroundSize(showClearTabs bool) string {
	if showClearTabs {
		return "100% 1px"
	}
	return "calc(100% - 4px) 1px"
}

// neutralHoverX chooses a viewport-clamped X coordinate outside toolboxRect so the
// pointer rests in content space for both left-side and right-side vertical sidebars.
// On narrow viewports it stays within [hoverAvoidMarginPx, windowWidth-hoverAvoidMarginPx]
// or centers if the viewport is too narrow for margins.
func neutralHoverX(tb domRect, windowWidth float64) float64 {
	if windowWidth <= hoverAvoidMarginPx*2 {
		return windowWidth * 0.5
	}
	minX := hoverAvoidMarginPx
	maxX := windowWidth - hoverAvoidMarginPx
	clamp := func(x float64) float64 {
		return min(max(x, minX), maxX)
	}

	tbCenter := tb.X + tb.Width*0.5
	if tbCenter > windowWidth*0.5 {
		x := clamp(min(tb.X-safeAreaOffsetPx, 150.0))
		if tb.contains(x, tb.Y+tb.Height*0.5, hoverAvoidMarginPx) {
			return minX
		}
		return x
	}

	x := clamp(max(tb.X+tb.Width+safeAreaOffsetPx, windowWidth-150.0))
	if tb.contains(x, tb.Y+tb.Height*0.5, hoverAvoidMarginPx) {
		return maxX
	}
	return x
}

// toolboxHoverPoint returns coordinates inside #navigator-toolbox guaranteed outside buttonRect.
// It prefers the vertical midpoint of the largest free band above or below the button so hovering
// exercises the half-opacity toolbox state without accidentally entering #tab-wand-button.
func toolboxHoverPoint(tb, btn domRect) (float64, float64) {
	pad := 8.0
	x := tb.X + tb.Width*0.5
	candidatesY := []float64{
		tb.Y + tb.Height*0.75,
		tb.Y + tb.Height*0.25,
		tb.Y + pad,
		tb.Y + tb.Height - pad,
	}
	for _, y := range candidatesY {
		if y >= tb.Y+pad && y <= tb.Y+tb.Height-pad && !btn.contains(x, y, hoverAvoidMarginPx) {
			return x, y
		}
	}
	candidatesX := []float64{
		tb.X + pad,
		tb.X + tb.Width - pad,
	}
	y := tb.Y + tb.Height*0.5
	for _, cx := range candidatesX {
		if !btn.contains(cx, y, 0) {
			return cx, y
		}
	}
	return x, y
}

// movePointer attempts W3C PerformActions first and falls back to Gecko's windowUtils.sendMouseEvent
// only if WebDriver:PerformActions itself returns an error.
func movePointer(ctx context.Context, c *MarionetteClient, x, y float64, hoverMethod *string) error {
	if !strings.HasPrefix(*hoverMethod, "windowUtils") {
		actions := []any{
			map[string]any{
				"type": "pointer",
				"id":   "mouse",
				"parameters": map[string]any{
					"pointerType": "mouse",
				},
				"actions": []any{
					map[string]any{
						"type":     "pointerMove",
						"duration": 0,
						"origin":   "viewport",
						"x":        int(x),
						"y":        int(y),
					},
				},
			},
		}
		if err := c.PerformActions(ctx, actions); err == nil {
			return nil
		}
		*hoverMethod = "windowUtils.sendMouseEvent"
	}

	raw, err := c.ExecuteScript(ctx, sendSyntheticMouseMoveJS, []any{x, y})
	if err != nil {
		return fmt.Errorf("synthetic mousemove: %w", err)
	}
	var resp struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return fmt.Errorf("decode synthetic mousemove: %w", err)
	}
	if !resp.OK {
		return fmt.Errorf("synthetic mousemove failed: %s", resp.Error)
	}
	return nil
}

// readWandState executes the embedded inspector script and decodes the current DOM/CSS snapshot.
func readWandState(ctx context.Context, c *MarionetteClient) (wandState, error) {
	raw, err := c.ExecuteScript(ctx, inspectWandStateJS, nil)
	if err != nil {
		return wandState{}, err
	}
	var st wandState
	if err := json.Unmarshal(raw, &st); err != nil {
		return wandState{}, fmt.Errorf("decode wand state: %w", err)
	}
	return st, nil
}

// errPollTimeout marks a pollWandState deadline expiration where reads succeeded
// but the predicate never matched, distinct from context cancellation or read errors.
var errPollTimeout = errors.New("timed out")

// pollWandState repeatedly calls readWandState every 50ms until pred returns true, timeout expires,
// or ctx is canceled. Returns errPollTimeout when reads succeed without matching, or a wrapped
// read/context error otherwise.
func pollWandState(ctx context.Context, c *MarionetteClient, timeout time.Duration, pred func(wandState) bool) (wandState, error) {
	deadline := time.Now().Add(timeout)
	var last wandState
	var lastErr error
	for {
		if err := ctx.Err(); err != nil {
			return last, err
		}
		st, err := readWandState(ctx, c)
		if err != nil {
			lastErr = err
		} else {
			last = st
			lastErr = nil
			if pred(st) {
				return st, nil
			}
		}
		if time.Now().After(deadline) {
			if lastErr != nil {
				return last, fmt.Errorf("timed out after %s (last err: %w)", timeout, lastErr)
			}
			return last, fmt.Errorf("%w after %s", errPollTimeout, timeout)
		}
		sleepWithContext(ctx, 50*time.Millisecond, nil)
	}
}

// readFileOrEmpty reads path and trims surrounding whitespace, returning "" on any read error.
// Used for optional diagnostic files so missing artifacts never mask the primary failure.
func readFileOrEmpty(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// formatStartupDiagnostics formats key DOM, layout, pref, and Sine artifact fields for startup errors.
func formatStartupDiagnostics(profile *Profile, st wandState, chromeCSS string) string {
	modsPath := filepath.Join(profile.Dir, chromeDirName, sineModsDirName, "mods.json")
	modsPresent := fileExists(modsPath)
	return fmt.Sprintf(
		"diagnostics: readyState=%q gBrowser=%v gZenWorkspaces=%v sep=%v btn=%v svg=%v "+
			"toolboxRect=%.1fx%.1f@(%.1f,%.1f) buttonRect=%.1fx%.1f@(%.1f,%.1f) win=%.0fx%.0f "+
			"mods.json=%v chrome.css=%q prefs(allowUnsafeJS=%v, disableAll=%v, showClearTabs=%v) profile=%s",
		st.ReadyState, st.HasGBrowser, st.HasWorkspaces, st.HasSeparator, st.HasButton, st.HasSVG,
		st.ToolboxRect.Width, st.ToolboxRect.Height, st.ToolboxRect.X, st.ToolboxRect.Y,
		st.ButtonRect.Width, st.ButtonRect.Height, st.ButtonRect.X, st.ButtonRect.Y,
		st.WindowWidth, st.WindowHeight,
		modsPresent, chromeCSS, st.AllowUnsafeJSPref, st.ModsDisableAllPref, st.ShowClearTabsPref, profile.Dir,
	)
}
