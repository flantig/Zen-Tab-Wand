package main

import (
	"strings"
	"testing"
)

func TestScenarioDispatchValidation(t *testing.T) {
	if !isSupportedScenario(scenarioWandFade) {
		t.Fatal("expected wand-fade to be supported")
	}
	if !isSupportedScenario(scenarioProgressStyles) {
		t.Fatal("expected progress-styles to be supported")
	}
	if isSupportedScenario("unknown") {
		t.Fatal("expected unknown scenario to be rejected")
	}
	if code := run([]string{"--scenario", "nope"}); code != 2 {
		t.Fatalf("run with invalid scenario returned %d, want 2", code)
	}
}

func TestProgressAssertionHelpers(t *testing.T) {
	base := domRect{X: 10, Y: 20, Width: 24, Height: 24}
	if !rectStable(base, domRect{X: 10.4, Y: 19.6, Width: 24.5, Height: 23.5}, progressRectTolPx) {
		t.Fatal("expected rect within tolerance to be stable")
	}
	if rectStable(base, domRect{X: 10, Y: 20, Width: 25.0, Height: 24}, progressRectTolPx) {
		t.Fatal("expected 1px width shift to fail rectStable")
	}

	for _, c := range []string{"transparent", "rgba(0, 0, 0, 0)", "rgb(0 0 0 / 0)"} {
		if !isTransparentColor(c) {
			t.Errorf("expected %q to count as transparent", c)
		}
	}
	if isTransparentColor("rgba(255, 255, 255, 0.1)") {
		t.Fatal("expected translucent white not to count as transparent")
	}

	if !isSeparatorProgressWidth(wandState{
		SeparatorRect:       domRect{Width: 200},
		SeparatorAfterWidth: "120px",
	}, 0.6, progressWidthTolPct) {
		t.Fatal("expected 120px/200px to match 60%")
	}
	if isSeparatorProgressWidth(wandState{
		SeparatorRect:       domRect{Width: 200},
		SeparatorAfterWidth: "80px",
	}, 0.6, progressWidthTolPct) {
		t.Fatal("expected 80px/200px to fail 60% check")
	}

	offset40 := 40.0
	offset72 := 72.0
	if !isRingArcOffsetForRatio(wandState{RingArcOffset: &offset40}, 0.6, progressRingTol) {
		t.Fatal("expected dashoffset 40 to match ratio 0.6")
	}
	if isRingArcOffsetForRatio(wandState{RingArcOffset: &offset72}, 0.6, progressRingTol) {
		t.Fatal("expected dashoffset 72 to fail ratio 0.6")
	}

	zero := 0.0
	if !isProgressIdle(wandState{
		Ready:       true,
		HasSVG:      true,
		Opacity:     &zero,
		StopDisplay: "none",
		RingDisplay: "none",
	}) {
		t.Fatal("expected clean idle state to pass isProgressIdle")
	}
	if isProgressIdle(wandState{
		Ready:         true,
		HasSVG:        true,
		Opacity:       &zero,
		ProgressStyle: "shimmer",
		StopDisplay:   "none",
		RingDisplay:   "none",
	}) {
		t.Fatal("expected lingering progressStyle to fail isProgressIdle")
	}

	if !isStopHoverColor("rgb(224, 108, 117)") {
		t.Fatal("expected rgb(224, 108, 117) to match stop hover color")
	}
	if isStopHoverColor("rgb(255, 255, 255)") {
		t.Fatal("expected white not to match stop hover color")
	}

	one := 1.0
	flushSepLine := domRect{X: 11, Y: 134.5, Width: 101.27, Height: 1}
	wandIcon := domRect{X: 114.27, Y: 127, Width: 16, Height: 16}
	boxRect := domRect{X: 114.27, Y: 127, Width: 16, Height: 16}
	centeredRing := domRect{X: 111.27, Y: 124, Width: 22, Height: 22}
	centeredStop := domRect{X: 119.77, Y: 132.5, Width: 5, Height: 5}
	if !matchesIndeterminateStyle(wandState{
		Ready:               true,
		HasSVG:              true,
		Opacity:             &one,
		ProgressState:       progressStateIndeterminate,
		ProgressColor:       progressDefaultColor,
		SeparatorLineRect:   flushSepLine,
		WandIconRect:        wandIcon,
		BoxRect:             boxRect,
		SeparatorAnimations: []string{"zao-progress-shimmer"},
		Animations:          []string{"zao-thinking-pulse"},
	}, "shimmer") {
		t.Fatal("expected valid shimmer indeterminate state to match")
	}
	if matchesIndeterminateStyle(wandState{
		Ready:               true,
		HasSVG:              true,
		Opacity:             &one,
		ProgressState:       progressStateIndeterminate,
		ProgressColor:       progressDefaultColor,
		SeparatorLineRect:   flushSepLine,
		WandIconRect:        wandIcon,
		BoxRect:             boxRect,
		SeparatorAnimations: []string{"zao-progress-solid-slide"},
		Animations:          []string{"zao-thinking-pulse"},
	}, "shimmer") {
		t.Fatal("expected wrong animation name to fail shimmer indeterminate")
	}

	ringIndet := wandState{
		ProgressState:         progressStateIndeterminate,
		ProgressColor:         progressDefaultColor,
		WandDisplay:           "none",
		StopDisplay:           "block",
		StopOpacity:           &one,
		StopColor:             "rgba(220, 224, 230, 0.9)",
		RingDisplay:           "block",
		RingOpacity:           &one,
		RingRect:              centeredRing,
		StopRect:              centeredStop,
		RingAnimations:        []string{"zao-spin"},
		RingArcStroke:         "rgba(220, 224, 230, 0.9)",
		RingArcOffset:         &offset72,
		ButtonColor:           "rgba(220, 224, 230, 0.9)",
		ButtonBackgroundColor: "rgba(0, 0, 0, 0)",
	}
	if !matchesIndeterminateStyle(ringIndet, "ring") {
		t.Fatal("expected valid ring indeterminate state to match")
	}
	ringMismatch := ringIndet
	ringMismatch.ButtonColor = "rgba(34, 34, 35, 0.9)"
	ringMismatch.StopColor = "rgb(255, 255, 255)"
	ringMismatch.RingArcStroke = "rgb(255, 255, 255)"
	if matchesIndeterminateStyle(ringMismatch, "ring") {
		t.Fatal("expected hardcoded white ring/stop on dark-text button to fail")
	}

	baseDet := wandState{
		Ready:               true,
		HasSVG:              true,
		Opacity:             &one,
		ProgressState:       progressStateDeterminate,
		ProgressPct:         "60%",
		ProgressColor:       progressDefaultColor,
		SeparatorRect:       domRect{Width: 200},
		SeparatorLineRect:   flushSepLine,
		WandIconRect:        wandIcon,
		BoxRect:             boxRect,
		SeparatorAfterWidth: "60.8px",
		SeparatorAnimations: []string{"zao-progress-sheen"},
	}
	if !matchesDeterminateStyle(baseDet, "shimmer") {
		t.Fatal("expected shimmer determinate-60 with sheen to match")
	}
	if matchesDeterminateStyle(baseDet, "solid") {
		t.Fatal("expected solid determinate-60 with sheen to fail")
	}

	if !matchesHoverStop(wandState{
		Hovered:               true,
		WandDisplay:           "none",
		StopDisplay:           "block",
		StopOpacity:           &one,
		StopColor:             "rgb(224, 108, 117)",
		RingRect:              centeredRing,
		StopRect:              centeredStop,
		ButtonBackgroundColor: "transparent",
	}, "ring") {
		t.Fatal("expected valid ring hover-stop state to match")
	}
	if matchesHoverStop(wandState{
		Hovered:               true,
		WandDisplay:           "none",
		StopDisplay:           "block",
		StopOpacity:           &one,
		StopColor:             "rgb(224, 108, 117)",
		RingRect:              domRect{X: 114.27, Y: 124, Width: 22, Height: 22},
		StopRect:              centeredStop,
		ButtonBackgroundColor: "transparent",
	}, "ring") {
		t.Fatal("expected off-center ring hover-stop state to fail")
	}
	if matchesHoverStop(wandState{
		Hovered:     true,
		WandDisplay: "block",
		StopDisplay: "block",
		StopOpacity: &one,
		StopColor:   "rgb(224, 108, 117)",
	}, "shimmer") {
		t.Fatal("expected visible wand icon to fail hover-stop")
	}

	// SeparatorLineRect takes precedence over SeparatorRect when present.
	if !isSeparatorProgressWidth(wandState{
		SeparatorRect:       domRect{Width: 200},
		SeparatorLineRect:   domRect{Width: 150},
		SeparatorAfterWidth: "90px",
	}, 0.6, progressWidthTolPct) {
		t.Fatal("expected 90px/150px to match 60% using SeparatorLineRect")
	}
}

func TestGeometryAssertionHelpers(t *testing.T) {
	ringCentered := domRect{X: 111.27, Y: 124, Width: 22, Height: 22}
	ringRotated := domRect{X: 106.73, Y: 119.47, Width: 31.07, Height: 31.07}
	stopCentered := domRect{X: 119.77, Y: 132.5, Width: 5, Height: 5}
	ringOffX := domRect{X: 114.27, Y: 124, Width: 22, Height: 22}
	ringOffY := domRect{X: 111.27, Y: 125, Width: 22, Height: 22}

	if !isRingStopCentered(wandState{RingRect: ringCentered, StopRect: stopCentered}) {
		t.Fatal("expected concentric ring and stop rect to pass isRingStopCentered")
	}
	if !isRingStopCentered(wandState{RingRect: ringRotated, StopRect: stopCentered}) {
		t.Fatal("expected rotated concentric ring bounding box to pass isRingStopCentered")
	}
	if isRingStopCentered(wandState{RingRect: ringOffX, StopRect: stopCentered}) {
		t.Fatal("expected 3px horizontal offset to fail isRingStopCentered")
	}
	if isRingStopCentered(wandState{RingRect: ringOffY, StopRect: stopCentered}) {
		t.Fatal("expected 1px vertical offset to fail isRingStopCentered")
	}
	if isRingStopCentered(wandState{RingRect: ringCentered}) {
		t.Fatal("expected missing stop rect to fail isRingStopCentered")
	}

	wand := domRect{X: 114.27, Y: 127, Width: 16, Height: 16}
	box := domRect{X: 114.27, Y: 127, Width: 16, Height: 16}
	if !isTrackFlushWithWand(wandState{
		SeparatorLineRect: domRect{X: 11, Width: 101.27},
		WandIconRect:      wand,
		BoxRect:           box,
		WandDisplay:       "block",
	}) {
		t.Fatal("expected 2px gap before wand to pass isTrackFlushWithWand")
	}
	if !isTrackFlushWithWand(wandState{
		SeparatorLineRect: domRect{X: 11, Width: 103.27},
		WandIconRect:      wand,
		BoxRect:           box,
		WandDisplay:       "block",
	}) {
		t.Fatal("expected 0px flush gap to pass isTrackFlushWithWand")
	}
	if isTrackFlushWithWand(wandState{
		SeparatorLineRect: domRect{X: 11, Width: 95.27},
		WandIconRect:      wand,
		BoxRect:           box,
		WandDisplay:       "block",
	}) {
		t.Fatal("expected 8px dead gap to fail isTrackFlushWithWand")
	}
	if isTrackFlushWithWand(wandState{
		SeparatorLineRect: domRect{X: 11, Width: 104.27},
		WandIconRect:      wand,
		BoxRect:           box,
		WandDisplay:       "block",
	}) {
		t.Fatal("expected 1px overshoot past wand to fail isTrackFlushWithWand")
	}
	if !isTrackFlushWithWand(wandState{
		SeparatorLineRect: domRect{X: 11, Width: 101.27},
		WandDisplay:       "none",
		BoxRect:           box,
	}) {
		t.Fatal("expected hidden wand fallback to BoxRect to pass isTrackFlushWithWand")
	}
}

func TestDarkFlagAndUserJS(t *testing.T) {
	cfgDefault, err := parseCLI([]string{"--scenario", "progress-styles"})
	if err != nil {
		t.Fatalf("parseCLI default failed: %v", err)
	}
	if cfgDefault.dark {
		t.Fatal("expected --dark to default to false")
	}

	cfgDark, err := parseCLI([]string{"--scenario", "progress-styles", "--dark"})
	if err != nil {
		t.Fatalf("parseCLI --dark failed: %v", err)
	}
	if !cfgDark.dark {
		t.Fatal("expected --dark to parse true")
	}

	lightJS, err := BuildUserJS(44556, false, nil)
	if err != nil {
		t.Fatalf("BuildUserJS light failed: %v", err)
	}
	if strings.Contains(lightJS, "ui.systemUsesDarkTheme") {
		t.Errorf("light user.js should not set ui.systemUsesDarkTheme:\n%s", lightJS)
	}

	darkJS, err := BuildUserJS(44556, true, map[string]any{
		"extensions.activeThemeID": "custom-theme@example.com",
	})
	if err != nil {
		t.Fatalf("BuildUserJS dark failed: %v", err)
	}
	for _, want := range []string{
		`user_pref("ui.systemUsesDarkTheme", 1);`,
		`user_pref("layout.css.prefers-color-scheme.content-override", 0);`,
		`user_pref("extensions.activeThemeID", "custom-theme@example.com");`,
	} {
		if !strings.Contains(darkJS, want) {
			t.Errorf("dark user.js missing %q\nfull content:\n%s", want, darkJS)
		}
	}
}
