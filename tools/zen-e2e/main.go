package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"
)

const (
	scenarioWandFade        = "wand-fade"
	scenarioProgressStyles  = "progress-styles"
	scenarioSettingsV11     = "settings-v11"
	scenarioPreviewModal    = "preview-modal"
	scenarioSortBatching    = "sort-batching"
	recorderScriptTimeoutMs = 20000
	marionetteDialTimeout   = 30 * time.Second
)

func isSupportedScenario(name string) bool {
	switch name {
	case scenarioWandFade, scenarioProgressStyles, scenarioSettingsV11, scenarioPreviewModal, scenarioSortBatching:
		return true
	default:
		return false
	}
}

type cliConfig struct {
	scenario      string
	outDir        string
	zenBinary     string
	repoRoot      string
	sourceProfile string
	keepProfile   bool
	headless      bool
	dark          bool
	sortTabs      int
	window        windowSize
	prefs         PrefMapFlag
}

func printErr(err error) {
	fmt.Fprintf(os.Stderr, "error: %v\n", err)
}

// resolveZenBinary picks the Zen binary from the CLI flag, $ZEN_BIN, or PATH.
// Otherwise it defaults to ~/.local/share/zen/zen, falling back to "zen" only if os.UserHomeDir fails.
func resolveZenBinary(explicit string) string {
	if explicit != "" {
		return explicit
	}
	if env := os.Getenv("ZEN_BIN"); env != "" {
		return env
	}
	if path, err := exec.LookPath("zen"); err == nil {
		return path
	}
	if home, err := os.UserHomeDir(); err == nil {
		return filepath.Join(home, ".local", "share", "zen", "zen")
	}
	return "zen"
}

// resolveOutDir returns an absolute output directory, defaulting relative to repoRoot rather than cwd.
// That avoids creating tools/zen-e2e/tools/zen-e2e/out when invoked from tools/zen-e2e/.
func resolveOutDir(explicit, repoRoot string) (string, error) {
	if explicit == "" {
		return filepath.Join(repoRoot, "tools", "zen-e2e", "out"), nil
	}
	return filepath.Abs(explicit)
}

// parseCLI parses command-line flags without exiting so unit tests can inspect flag handling.
func parseCLI(args []string) (cliConfig, error) {
	var cfg cliConfig
	fs := flag.NewFlagSet("zen-e2e", flag.ContinueOnError)
	fs.StringVar(&cfg.scenario, "scenario", scenarioWandFade, "scenario to run (wand-fade, progress-styles, settings-v11, preview-modal, sort-batching)")
	fs.StringVar(&cfg.outDir, "out", "", "output directory for video, keyframes, and frames (default: <repo>/tools/zen-e2e/out)")
	fs.StringVar(&cfg.zenBinary, "zen", "", "path to Zen Browser binary (default: $ZEN_BIN, PATH, or ~/.local/share/zen/zen)")
	fs.StringVar(&cfg.repoRoot, "repo", "", "path to Zen Tab Wand repo root (auto-detected if empty)")
	fs.StringVar(&cfg.sourceProfile, "source-profile", "", "source Zen profile containing chrome/utils and chrome/JS")
	fs.BoolVar(&cfg.keepProfile, "keep-profile", false, "keep the temporary Zen profile directory after exit")
	fs.BoolVar(&cfg.headless, "headless", true, "run Zen in headless mode")
	fs.BoolVar(&cfg.dark, "dark", false, "apply dark theme prefs before --pref overrides")
	fs.IntVar(&cfg.sortTabs, "sort-tabs", 0, "sort-batching only: number of fixture tabs to open (default 0 = all 120; use a small number with a batch size --pref for cheap debugging)")
	fs.Var(&cfg.window, "window", "window size WxH for settings-v11, preview-modal, and sort-batching (default: scenario-specific)")
	fs.Var(&cfg.prefs, "pref", "override a user.js pref as key=value (repeatable)")
	if err := fs.Parse(args); err != nil {
		return cfg, err
	}
	return cfg, nil
}

func main() {
	os.Exit(run(os.Args[1:]))
}

// run wires discovery, isolated profile setup, Zen process lifecycle, Marionette control,
// and scenario execution, returning a process exit code (0 pass, 1 runtime/assertion fail, 2 usage).
func run(args []string) int {
	cfg, err := parseCLI(args)
	if err != nil {
		printErr(err)
		return 2
	}
	if !isSupportedScenario(cfg.scenario) {
		fmt.Fprintf(os.Stderr, "error: unknown scenario %q (supported: %s, %s, %s, %s, %s)\n", cfg.scenario, scenarioWandFade, scenarioProgressStyles, scenarioSettingsV11, scenarioPreviewModal, scenarioSortBatching)
		return 2
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	// Release signal interception after the first signal so a second Ctrl-C terminates immediately.
	go func() {
		<-ctx.Done()
		stop()
	}()

	repoRoot, err := DiscoverRepoRoot(cfg.repoRoot)
	if err != nil {
		printErr(err)
		return 1
	}
	sourceProfile, err := DiscoverSourceProfile(cfg.sourceProfile)
	if err != nil {
		printErr(err)
		return 1
	}
	port, err := PickFreePort()
	if err != nil {
		printErr(err)
		return 1
	}
	outAbs, err := resolveOutDir(cfg.outDir, repoRoot)
	if err != nil {
		printErr(fmt.Errorf("resolve out dir: %w", err))
		return 1
	}
	zenBin := resolveZenBinary(cfg.zenBinary)

	profile, err := BuildProfile(ProfileConfig{
		RepoRoot:      repoRoot,
		SourceProfile: sourceProfile,
		Port:          port,
		Keep:          cfg.keepProfile,
		Dark:          cfg.dark,
		PrefOverrides: cfg.prefs,
	})
	if err != nil {
		printErr(fmt.Errorf("build profile: %w", err))
		return 1
	}
	defer func() {
		if cErr := profile.Cleanup(); cErr != nil {
			fmt.Fprintf(os.Stderr, "warning: cleanup profile %s: %v\n", profile.Dir, cErr)
		}
	}()

	proc, err := StartZen(ZenConfig{
		Binary:     zenBin,
		ProfileDir: profile.Dir,
		Headless:   cfg.headless,
	})
	if err != nil {
		printErr(err)
		return 1
	}
	defer proc.Close()

	addr := fmt.Sprintf("127.0.0.1:%d", port)
	client, err := DialMarionette(ctx, addr, marionetteDialTimeout, proc.Exited())
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\nzen stderr tail:\n%s\n", err, proc.StderrTail(20))
		return 1
	}
	defer func() {
		if ctx.Err() == nil {
			delCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = client.DeleteSession(delCtx)
			cancel()
		}
		_ = client.Close()
	}()

	if err := client.NewSession(ctx, nil); err != nil {
		fmt.Fprintf(os.Stderr, "error: NewSession: %v\n", err)
		return 1
	}
	if err := client.SetScriptTimeout(ctx, recorderScriptTimeoutMs); err != nil {
		fmt.Fprintf(os.Stderr, "error: SetScriptTimeout: %v\n", err)
		return 1
	}
	if err := client.SetContext(ctx, "chrome"); err != nil {
		fmt.Fprintf(os.Stderr, "error: SetContext(chrome): %v\n", err)
		return 1
	}
	// Resize via chrome JS because Zen treats --window-size width,height as a URL outside --screenshot.
	if _, err := client.ExecuteScript(ctx, `window.resizeTo(1280, 800); return [window.outerWidth, window.outerHeight];`, nil); err != nil {
		fmt.Fprintf(os.Stderr, "warning: resizeTo(1280, 800) failed: %v\n", err)
	}

	var report *ScenarioReport
	switch cfg.scenario {
	case scenarioWandFade:
		report, err = runWandFade(ctx, client, profile, outAbs)
	case scenarioProgressStyles:
		report, err = runProgressStyles(ctx, client, profile, outAbs)
	case scenarioSettingsV11:
		report, err = runSettingsV11(ctx, client, profile, outAbs, cfg.dark, cfg.window)
	case scenarioPreviewModal:
		report, err = runPreviewModal(ctx, client, profile, outAbs, cfg.dark, cfg.window)
	case scenarioSortBatching:
		report, err = runSortBatching(ctx, client, profile, outAbs, cfg.window, sortOptionsFrom(cfg))
	}
	if report != nil {
		printReport(report, profile)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\nzen stderr tail:\n%s\n", err, proc.StderrTail(20))
		return 1
	}
	if !report.AllPassed() {
		return 1
	}
	return 0
}

func calcFPS(frames int, durationMs float64) float64 {
	if frames <= 1 || durationMs <= 0 {
		return 0
	}
	return float64(frames-1) / (durationMs / 1000.0)
}

// printReport prints a concise summary of scenario assertions, capture metrics, and output files.
func printReport(r *ScenarioReport, profile *Profile) {
	fmt.Printf("Scenario: %s\n", r.Scenario)
	fmt.Printf("Profile:  %s (keep=%v)\n", profile.Dir, profile.Keep)
	if r.HoverMethod != "" {
		fmt.Printf("Hover:    %s\n", r.HoverMethod)
	}
	if len(r.Clips) == 0 && r.FrameCount > 0 {
		fmt.Printf("Capture:  %d frames over %.0fms (%.1f effective fps)\n", r.FrameCount, r.DurationMs, calcFPS(r.FrameCount, r.DurationMs))
	}
	if r.SineChromeCSS != "" {
		fmt.Printf("chrome.css generated by Sine: yes (%d bytes)\n", len(r.SineChromeCSS))
	}
	fmt.Println("Assertions:")
	for _, a := range r.Assertions {
		status := "PASS"
		if !a.Passed {
			status = "FAIL"
		}
		fmt.Printf("  [%s] %s: %s\n", status, a.Name, a.Detail)
	}
	if len(r.Clips) > 0 {
		fmt.Println("Clips:")
		for _, clip := range r.Clips {
			fmt.Printf("  %s: %d frames over %.0fms (%.1f effective fps)\n", clip.Label, clip.FrameCount, clip.DurationMs, calcFPS(clip.FrameCount, clip.DurationMs))
			if clip.VideoPath != "" && fileExists(clip.VideoPath) {
				fmt.Printf("    Video: %s\n", clip.VideoPath)
			}
			if clip.SheetPath != "" && fileExists(clip.SheetPath) {
				fmt.Printf("    Sheet: %s\n", clip.SheetPath)
			}
		}
	} else {
		if r.VideoPath != "" && fileExists(r.VideoPath) {
			fmt.Printf("Video:    %s\n", r.VideoPath)
		}
		if r.SheetPath != "" && fileExists(r.SheetPath) {
			fmt.Printf("Sheet:    %s\n", r.SheetPath)
		}
	}
	if r.FailureScreenshot != "" {
		fmt.Printf("Failure:  %s\n", r.FailureScreenshot)
	}
}
