package main

import "testing"

func TestV11ScenarioDispatchAndFlags(t *testing.T) {
	for _, name := range []string{scenarioSettingsV11, scenarioPreviewModal} {
		if !isSupportedScenario(name) {
			t.Fatalf("expected %q to be supported", name)
		}
	}

	cfgDark, err := parseCLI([]string{"--scenario", scenarioSettingsV11, "--dark"})
	if err != nil {
		t.Fatalf("parseCLI settings-v11 --dark failed: %v", err)
	}
	if cfgDark.scenario != scenarioSettingsV11 || !cfgDark.dark {
		t.Fatalf("unexpected settings-v11 config: %+v", cfgDark)
	}

	cfgLight, err := parseCLI([]string{"--scenario", scenarioPreviewModal})
	if err != nil {
		t.Fatalf("parseCLI preview-modal failed: %v", err)
	}
	if cfgLight.scenario != scenarioPreviewModal || cfgLight.dark {
		t.Fatalf("unexpected preview-modal config: %+v", cfgLight)
	}

	if got := themeLabel(true); got != "dark" {
		t.Fatalf("themeLabel(true) = %q, want dark", got)
	}
	if got := themeLabel(false); got != "light" {
		t.Fatalf("themeLabel(false) = %q, want light", got)
	}
}

func TestV11SettingsChecks(t *testing.T) {
	report := &ScenarioReport{Scenario: scenarioSettingsV11}
	evalSettingsChecks(report, settingsProbeResult{
		TabCount:           4,
		NestedButtonCount:  0,
		VisibleOrphanSeps:  0,
		SwitchAligned:      true,
		CloseButtonFocused: true,
		HasRightTabSummary: false,
	}, "appearance")
	evalSettingsChecks(report, settingsProbeResult{
		HasPopoverStops:   true,
		NestedButtonCount: 0,
	}, "popover")
	evalSettingsChecks(report, settingsProbeResult{
		AIEngineOffValue: "off",
	}, "ai")
	evalSettingsChecks(report, settingsProbeResult{
		SkipPillRadius:    "999px",
		ReopenIdempotent:  true,
		NestedButtonCount: 0,
	}, "data")
	evalSettingsChecks(report, settingsProbeResult{ScrollTop: 120, TopBarSticky: true}, "scrolled")
	if !report.AllPassed() {
		t.Fatalf("expected all settings-v11 checks to pass: %+v", report.Assertions)
	}

	bad := &ScenarioReport{Scenario: scenarioSettingsV11}
	evalSettingsChecks(bad, settingsProbeResult{
		TabCount:           3,
		NestedButtonCount:  1,
		VisibleOrphanSeps:  1,
		HasRightTabSummary: true,
	}, "appearance")
	if bad.AllPassed() {
		t.Fatal("expected invalid settings-v11 appearance probe to fail")
	}

	badData := &ScenarioReport{Scenario: scenarioSettingsV11}
	evalSettingsChecks(badData, settingsProbeResult{
		SkipPillRadius:    "5px",
		ReopenIdempotent:  true,
		NestedButtonCount: 0,
	}, "data")
	if badData.AllPassed() {
		t.Fatal("expected invalid settings-v11 data probe to fail")
	}
	unscrolled := &ScenarioReport{Scenario: scenarioSettingsV11}
	evalSettingsChecks(unscrolled, settingsProbeResult{TopBarSticky: true}, "scrolled")
	if unscrolled.AllPassed() {
		t.Fatal("the sticky top bar check requires actual scroll")
	}
}

func TestV11PreviewChecks(t *testing.T) {
	report := &ScenarioReport{Scenario: scenarioPreviewModal}
	evalPreviewChecks(report, previewProbeResult{
		NestedButtonCount: 0,
		TitleAttrCount:    0,
		HasNewsHost:       true,
		HasMultiCluster:   true,
		HasWarnHelper:     true,
		ReassignLabels:    []string{"Planned groups", "Existing groups", "New groups"},
		HasReassignNote:   true,
	}, "open")
	evalPreviewChecks(report, previewProbeResult{
		TooltipInDialog: true,
		TooltipPosition: "fixed",
		TooltipClamped:  true,
	}, "tooltip")
	evalPreviewChecks(report, previewProbeResult{PartialBadgeText: "1/2"}, "partial")
	evalPreviewChecks(report, previewProbeResult{RowSkippedPressed: "false"}, "row-skip")
	evalPreviewChecks(report, previewProbeResult{NarrowOverflowPx: 0}, "narrow")
	if !report.AllPassed() {
		t.Fatalf("expected all preview-modal checks to pass: %+v", report.Assertions)
	}

	bad := &ScenarioReport{Scenario: scenarioPreviewModal}
	evalPreviewChecks(bad, previewProbeResult{
		TitleAttrCount: 1,
		ReassignLabels: []string{"Planned groups", "Existing rules", "New groups"},
	}, "open")
	if bad.AllPassed() {
		t.Fatal("expected invalid preview-modal open probe to fail")
	}
}

func TestWindowSizeFlag(t *testing.T) {
	cfg, err := parseCLI([]string{"--scenario", scenarioSettingsV11, "--window", "1366x768"})
	if err != nil {
		t.Fatalf("parseCLI --window failed: %v", err)
	}
	if cfg.window.w != 1366 || cfg.window.h != 768 {
		t.Fatalf("unexpected window: %+v", cfg.window)
	}
	if got := cfg.window.orDefault(1280, 1200); got.w != 1366 || got.h != 768 {
		t.Fatalf("override should win, got %+v", got)
	}
	if got := (windowSize{}).orDefault(1280, 1200); got.w != 1280 || got.h != 1200 {
		t.Fatalf("default should apply, got %+v", got)
	}
	for _, bad := range []string{"1366", "0x768", "axb", "-1x5"} {
		if _, err := parseCLI([]string{"--window", bad}); err == nil {
			t.Fatalf("expected error for --window %q", bad)
		}
	}
}
