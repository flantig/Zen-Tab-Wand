package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	sortWindowWidth  = 1000
	sortWindowHeight = 2000
	sortOllamaURL    = "http://localhost:11434"
	sortOllamaModel  = "ministral-3:8b"
	sortBatchPref    = "extensions.zen-auto-organize.ai-ollama-batch-size"
	sortUserAgent    = "zen-e2e-sort-batching/1.0 (local manual test of Zen Tab Wand)"
	sortSeedTimeout  = 90 * time.Second
	sortHoldTimeout  = 15 * time.Minute // a real model is slow; waits poll, so this only bounds a hang
	sortDoneTimeout  = 30 * time.Minute
	sortPollEvery    = 500 * time.Millisecond
	sortHeldBatch    = 2 // classification parked in the proxy for the mid-run frame
	sortPreflightMax = 10 * time.Second
)

//go:embed js/sort_batching.js
var sortBatchingJS string

// sortOptions tunes a sort-batching run. The zero value is the full 120-tab, batch-size-50 run.
type sortOptions struct {
	Tabs      int // 0 keeps all fixture tabs; smaller values are for cheap debugging runs
	BatchSize int // mirrors the batch size pref passed through --pref; 0 means the default
}

// sortOptionsFrom reads the tab count flag and any batch size --pref override.
func sortOptionsFrom(cfg cliConfig) sortOptions {
	opts := sortOptions{Tabs: cfg.sortTabs}
	switch v := cfg.prefs[sortBatchPref].(type) {
	case int:
		opts.BatchSize = v
	case string:
		opts.BatchSize, _ = strconv.Atoi(v)
	}
	return opts
}

func (o sortOptions) batchSize() int {
	if o.BatchSize > 0 {
		return o.BatchSize
	}
	return sortBatchSize
}

type probeTab struct {
	Title string `json:"title"`
	Host  string `json:"host"`
	Group string `json:"group"`
}

type sortProbe struct {
	OK            bool       `json:"ok"`
	Error         string     `json:"error"`
	ProgressState string     `json:"progressState"`
	Tabs          []probeTab `json:"tabs"`
	Groups        []string   `json:"groups"`
	Sidebar       *shotRect  `json:"sidebar"`
}

func (p sortProbe) allGrouped() bool {
	return !slices.ContainsFunc(p.Tabs, func(t probeTab) bool { return t.Group == "" })
}

// sortFixture bundles the local page server, the recording proxy, and the tabs they serve.
type sortFixture struct {
	tabs  []seedTab
	pages *http.Server
	port  int
	proxy *ollamaProxy
}

// checkRealOllama fails clearly when the local Ollama daemon or the model is missing.
func checkRealOllama(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, sortPreflightMax)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, sortOllamaURL+"/api/tags", nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", sortUserAgent)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return fmt.Errorf("sort-batching needs the local Ollama at %s: %w", sortOllamaURL, err)
	}
	defer resp.Body.Close()
	var tags struct {
		Models []struct {
			Name string `json:"name"`
		} `json:"models"`
	}
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || json.Unmarshal(body, &tags) != nil {
		return fmt.Errorf("sort-batching: Ollama /api/tags answered HTTP %d: %.200s", resp.StatusCode, body)
	}
	for _, m := range tags.Models {
		if m.Name == sortOllamaModel {
			return nil
		}
	}
	return fmt.Errorf("sort-batching needs model %s, which is not installed in Ollama (run `ollama pull %s`)", sortOllamaModel, sortOllamaModel)
}

func startSortFixture(opts sortOptions) (*sortFixture, error) {
	proxy, err := startOllamaProxy(sortOllamaURL)
	if err != nil {
		return nil, err
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		proxy.Close()
		return nil, fmt.Errorf("listen page server: %w", err)
	}
	fx := &sortFixture{tabs: fixtureTabs(opts.Tabs), proxy: proxy, port: ln.Addr().(*net.TCPAddr).Port}
	fx.pages = &http.Server{Handler: http.HandlerFunc(fx.servePage), ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = fx.pages.Serve(ln) }()
	return fx, nil
}

func (f *sortFixture) Close() {
	f.proxy.Close()
	_ = f.pages.Close()
}

// servePage answers /p/<id> with a minimal HTML page titled after the fixture tab.
func (f *sortFixture) servePage(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.Atoi(strings.TrimPrefix(r.URL.Path, "/p/"))
	i := slices.IndexFunc(f.tabs, func(t seedTab) bool { return t.ID == id })
	if err != nil || i < 0 {
		http.NotFound(w, r)
		return
	}
	title := html.EscapeString(f.tabs[i].Title)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	fmt.Fprintf(w, "<!doctype html><meta charset=\"utf-8\"><title>%s</title><h1>%s</h1>", title, title)
}

// tabURLs returns the page URLs in the order to call addTab. Zen puts each new tab at the top of
// the unpinned list, so opening the fixture in reverse leaves the strip in fixture order; the
// batch assertions fail loudly if that ever changes.
func (f *sortFixture) tabURLs() []string {
	urls := mapSlice(f.tabs, func(t seedTab) string {
		return fmt.Sprintf("http://%s:%d%s", t.Host, f.port, pagePath(t.ID))
	})
	slices.Reverse(urls)
	return urls
}

func sortProbeStep(ctx context.Context, c *MarionetteClient, modID, step string, payload map[string]any) (sortProbe, error) {
	res, err := execJSONScript[sortProbe](ctx, c, sortBatchingJS, []any{modID, step, payload})
	if err != nil {
		return res, fmt.Errorf("sort-batching %s: %w", step, err)
	}
	if !res.OK {
		return res, fmt.Errorf("sort-batching %s failed: %s", step, res.Error)
	}
	return res, nil
}

// pollUntil calls check every sortPollEvery until it reports done, errors, or the timeout hits.
func pollUntil(ctx context.Context, timeout time.Duration, what string, check func() (bool, error)) error {
	deadline := time.Now().Add(timeout)
	for {
		done, err := check()
		if err != nil {
			return err
		}
		if done {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("timed out after %s waiting for %s", timeout, what)
		}
		if err := waitSettle(ctx, sortPollEvery); err != nil {
			return err
		}
	}
}

// captureSidebar screenshots the window and crops it to the sidebar (navigator toolbox) rect.
func captureSidebar(ctx context.Context, c *MarionetteClient, outDir, name string, rect *shotRect) (string, error) {
	path, err := captureShot(ctx, c, outDir, name)
	if err != nil || rect == nil {
		return path, err
	}
	geometry := fmt.Sprintf("%.0fx%.0f+%.0f+%.0f", rect.W, rect.H, rect.X, rect.Y)
	return path, runMagick(ctx, "crop "+name, path, "-crop", geometry, "+repage", path)
}

// runSortBatching drives a real wand sort of the fixture tabs against the user's local Ollama
// (through a recording proxy) in the isolated Zen: BEFORE shot, a mid-run shot parked on batch
// 2, AFTER shot, structural assertions, batches.json, and an annotated before | after | batches
// composite. It is manual and heavyweight; nothing runs it by default.
func runSortBatching(ctx context.Context, c *MarionetteClient, profile *Profile, outDir string, win windowSize, opts sortOptions) (report *ScenarioReport, runErr error) {
	report = &ScenarioReport{Scenario: scenarioSortBatching}
	if err := checkRealOllama(ctx); err != nil {
		return report, err
	}
	_, finish, err := beginScenario(ctx, c, profile, report, outDir)
	if err != nil {
		return report, err
	}
	defer finish(&runErr)
	fx, err := startSortFixture(opts)
	if err != nil {
		return report, err
	}
	defer fx.Close()
	defer func() { _, _ = sortProbeStep(ctx, c, profile.ModID, "cleanup", nil) }()

	size := win.orDefault(sortWindowWidth, sortWindowHeight)
	if err := resizeWindow(ctx, c, size.w, size.h); err != nil {
		return report, fmt.Errorf("resize sort-batching viewport: %w", err)
	}
	before, err := seedTabs(ctx, c, profile, fx)
	if err != nil {
		return report, err
	}
	beforePath, err := captureSidebar(ctx, c, outDir, "sort-batching-before.png", before.Sidebar)
	if err != nil {
		return report, err
	}
	if err := triggerAndCaptureMidRun(ctx, c, profile, fx, report, outDir, opts); err != nil {
		return report, err
	}
	after, err := waitForSortDone(ctx, c, profile, fx, opts)
	if err != nil {
		return report, err
	}
	afterPath, err := captureSidebar(ctx, c, outDir, "sort-batching-after.png", after.Sidebar)
	if err != nil {
		return report, err
	}
	ev := sortEvidence{Tabs: fx.tabs, BatchSize: opts.batchSize(), Requests: fx.proxy.Requests(), MaxInFlight: fx.proxy.MaxInFlight(), Before: before, After: after}
	evalSortBatching(report, ev)
	return report, writeSortOutputs(ctx, report, outDir, beforePath, afterPath, ev)
}

// triggerAndCaptureMidRun clicks the wand and, when there are at least two batches, parks the
// second classification in the proxy to screenshot the progress indicator, then releases it.
func triggerAndCaptureMidRun(ctx context.Context, c *MarionetteClient, profile *Profile, fx *sortFixture, report *ScenarioReport, outDir string, opts sortOptions) error {
	hold := batchCount(len(fx.tabs), opts.batchSize()) >= sortHeldBatch
	release := func() {}
	if hold {
		release = fx.proxy.Hold(sortHeldBatch)
	}
	defer release()
	if _, err := sortProbeStep(ctx, c, profile.ModID, "click", nil); err != nil {
		return err
	}
	if !hold {
		return nil
	}
	err := pollUntil(ctx, sortHoldTimeout, fmt.Sprintf("classification %d to arrive", sortHeldBatch), func() (bool, error) {
		return fx.proxy.Waiting(sortHeldBatch), nil
	})
	if err != nil {
		return err
	}
	held, err := sortProbeStep(ctx, c, profile.ModID, "tabs", nil)
	if err != nil {
		return err
	}
	report.record("sort_batching_progress_visible", held.ProgressState != "", fmt.Sprintf("wand progress state while batch %d is pending: %q", sortHeldBatch, held.ProgressState))
	if _, err := captureSidebar(ctx, c, outDir, "sort-batching-progress.png", held.Sidebar); err != nil {
		return err
	}
	release()
	return nil
}

// seedTabs applies the prefs, opens the fixture tabs, and waits until every title has loaded.
func seedTabs(ctx context.Context, c *MarionetteClient, profile *Profile, fx *sortFixture) (sortProbe, error) {
	payload := map[string]any{"ollamaURL": fx.proxy.URL(), "model": sortOllamaModel, "urls": fx.tabURLs()}
	if _, err := sortProbeStep(ctx, c, profile.ModID, "seed", payload); err != nil {
		return sortProbe{}, err
	}
	var last sortProbe
	err := pollUntil(ctx, sortSeedTimeout, "all fixture tab titles to load", func() (bool, error) {
		var err error
		last, err = sortProbeStep(ctx, c, profile.ModID, "tabs", nil)
		return err == nil && missingTitles(fx.tabs, last.Tabs) == 0 && len(last.Tabs) == len(fx.tabs), err
	})
	if err != nil {
		return last, fmt.Errorf("%w (%d of %d titles loaded, %d eligible tabs)", err, len(fx.tabs)-missingTitles(fx.tabs, last.Tabs), len(fx.tabs), len(last.Tabs))
	}
	return last, nil
}

// waitForSortDone waits for every classification request, a cleared wand progress state, and a
// tab list that stays unchanged across two polls. Tabs the model skipped stay ungrouped.
func waitForSortDone(ctx context.Context, c *MarionetteClient, profile *Profile, fx *sortFixture, opts sortOptions) (sortProbe, error) {
	want := batchCount(len(fx.tabs), opts.batchSize())
	var last sortProbe
	var prev string
	err := pollUntil(ctx, sortDoneTimeout, "the sort to finish and tabs to be grouped", func() (bool, error) {
		var err error
		if last, err = sortProbeStep(ctx, c, profile.ModID, "tabs", nil); err != nil {
			return false, err
		}
		snapshot, _ := json.Marshal([]any{last.Tabs, last.Groups})
		settled := string(snapshot) == prev
		prev = string(snapshot)
		return settled && countClassify(fx.proxy.Requests()) >= want && last.ProgressState == "", nil
	})
	return last, err
}

func writeSortOutputs(ctx context.Context, report *ScenarioReport, outDir, beforePath, afterPath string, ev sortEvidence) error {
	recs := buildBatchRecords(ev.Requests, familyByTitle(ev.Tabs))
	summary := sortBatchSummary{
		Model: sortOllamaModel, BatchSize: ev.BatchSize, TabTotal: len(ev.Tabs), Batches: recs,
		LiveGroups: liveTally(ev.After.Tabs), Analysis: analyzeSort(recs, ev.After.Tabs, ev.Tabs),
	}
	raw, err := json.MarshalIndent(summary, "", "  ")
	if err != nil {
		return fmt.Errorf("encode batches.json: %w", err)
	}
	if err := os.WriteFile(filepath.Join(outDir, "batches.json"), append(raw, '\n'), 0o644); err != nil {
		return fmt.Errorf("write batches.json: %w", err)
	}
	composite := filepath.Join(outDir, "sort-batching-annotated.png")
	if err := renderSortComposite(ctx, beforePath, afterPath, composite, summary); err != nil {
		return err
	}
	report.SheetPath = composite
	return nil
}
