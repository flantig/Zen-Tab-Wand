package main

import (
	"slices"
	"strings"
	"testing"
)

// fakeSort simulates a finished batched sort without Zen or Ollama: it cuts the planned
// batches, answers each tab through nameFor, and builds the matching proxy log and tab state.
func fakeSort(tabs []seedTab, size int, nameFor func(seedTab, int) string) sortEvidence {
	ev := sortEvidence{Tabs: tabs, BatchSize: size, MaxInFlight: 1}
	live := map[string]string{}
	var labels []string
	for bi, batch := range planBatches(tabs, size) {
		req := proxyRequest{Seq: len(ev.Requests) + 1, Kind: kindUnified, Classify: bi + 1, Status: 200, Response: "{}"}
		merge := proxyRequest{Seq: req.Seq + 1, Kind: kindMerge, Status: 200, Response: "{}", MergeMap: map[string]string{}}
		for i, t := range batch {
			g := nameFor(t, bi+1)
			req.Tabs = append(req.Tabs, promptTab{Index: i, Host: t.Host, Title: t.Title, Group: g})
			if g == "skipped" {
				continue
			}
			live[t.Title] = g
			if !slices.Contains(merge.Categories, g) {
				merge.Categories = append(merge.Categories, g)
				merge.MergeMap[g] = g
			}
			if !slices.Contains(labels, g) {
				labels = append(labels, g)
			}
		}
		ev.Requests = append(ev.Requests, req, merge)
	}
	for _, t := range tabs {
		ev.Before.Tabs = append(ev.Before.Tabs, probeTab{Title: t.Title, Host: t.Host})
		ev.After.Tabs = append(ev.After.Tabs, probeTab{Title: t.Title, Host: t.Host, Group: live[t.Title]})
	}
	ev.After.Groups = labels
	return ev
}

// splitPython names Python tabs of batch 2 differently, like a model that sees fewer tabs at once.
func splitPython(t seedTab, batch int) string {
	if t.Family == "Python" && batch == 2 {
		return "Python Tutorials"
	}
	return t.Family
}

func TestFixtureSpreadsEveryFamilyAcrossAllBatches(t *testing.T) {
	tabs := fixtureTabs(0)
	if len(tabs) != 120 {
		t.Fatalf("fixture has %d tabs, want 120", len(tabs))
	}
	seen := map[string]bool{}
	for _, tab := range tabs {
		if key := tab.Host + "|" + tab.Title; seen[key] {
			t.Errorf("duplicate host+title %q", key)
		} else {
			seen[key] = true
		}
		if strings.ContainsAny(tab.Title, "\"%\\\n") || len(tab.Title) > 100 {
			t.Errorf("title %q is not prompt-safe", tab.Title)
		}
	}
	batches := planBatches(tabs, sortBatchSize)
	sizes := mapSlice(batches, func(b []seedTab) int { return len(b) })
	if !slices.Equal(sizes, []int{50, 50, 20}) {
		t.Fatalf("batch sizes = %v, want [50 50 20]", sizes)
	}
	perFamily := map[string]map[int]bool{}
	for bi, batch := range batches {
		for _, tab := range batch {
			if tab.Batch != bi+1 {
				t.Errorf("%q declared batch %d but is opened into batch %d", tab.Title, tab.Batch, bi+1)
			}
			if perFamily[tab.Family] == nil {
				perFamily[tab.Family] = map[int]bool{}
			}
			perFamily[tab.Family][bi+1] = true
		}
	}
	if len(perFamily) != 8 {
		t.Errorf("families = %d, want 8", len(perFamily))
	}
	for fam, in := range perFamily {
		if len(in) != 3 {
			t.Errorf("family %s only appears in batches %v", fam, in)
		}
	}
}

func TestFixtureTabsAreDeterministicOpenOrder(t *testing.T) {
	all := fixtureTabs(0)
	sub := fixtureTabs(12)
	if len(sub) != 12 || !slices.EqualFunc(sub, fixtureTabs(12), func(a, b seedTab) bool { return a.ID == b.ID }) {
		t.Fatalf("subset len=%d or not stable", len(sub))
	}
	if got := mapSlice(planBatches(sub, 5), func(b []seedTab) int { return len(b) }); !slices.Equal(got, []int{5, 5, 2}) {
		t.Fatalf("12 tabs at size 5 batch as %v", got)
	}
	if len(fixtureTabs(500)) != 120 || len(all) != 120 {
		t.Fatal("out of range subset must keep every tab")
	}
	ids := mapSlice(all, func(s seedTab) int { return s.ID })
	if slices.IsSorted(ids) {
		t.Fatal("open order must be shuffled inside each batch")
	}
	slices.Sort(ids)
	for i, id := range ids {
		if id != i {
			t.Fatalf("open order is not a permutation at %d", i)
		}
	}
}

func TestBuildBatchRecordsAppliesMergeRenamesAndSkips(t *testing.T) {
	reqs := []proxyRequest{
		{Seq: 1, Kind: kindUnified, Classify: 1, Tabs: []promptTab{{0, "h", "A", "Python Docs"}, {1, "h", "B", "python docs "}, {2, "h", "C", "Cooking"}, {3, "h", "D", "skipped"}, {4, "h", "E", ""}}},
		{Seq: 2, Kind: kindMerge, Categories: []string{"Python Docs", "Cooking"}, MergeMap: map[string]string{"Python Docs": "Python", "Cooking": "Cooking"}},
	}
	recs := buildBatchRecords(reqs, map[string]string{"A": "Python"})
	rec := recs[0]
	if len(recs) != 1 || rec.Skipped != 2 || rec.Tabs[0].Family != "Python" || rec.Tabs[0].Group != "Python" || rec.Tabs[1].Group != "Python" {
		t.Fatalf("record = %+v", rec)
	}
	if got := rec.Groups; len(got) != 2 || got[0] != (groupCount{"Python", 2}) || got[1] != (groupCount{"Cooking", 1}) {
		t.Fatalf("groups = %+v", got)
	}
	if rec.Merges[0].Renames["Python Docs"] != "Python" || len(rec.Merges[0].Renames) != 1 {
		t.Fatalf("renames = %+v", rec.Merges[0].Renames)
	}
	if ok, _ := mergeBounded(recs); !ok {
		t.Fatal("merge naming only the batch's own categories must be bounded")
	}
	recs[0].Merges[0].Categories = append(recs[0].Merges[0].Categories, "Elsewhere")
	if ok, _ := mergeBounded(recs); ok {
		t.Fatal("merge naming a foreign category must not be bounded")
	}
}

func TestAnalyzeSortFindsCoalescedAndSplitFamilies(t *testing.T) {
	ev := fakeSort(fixtureTabs(0), 50, splitPython)
	recs := buildBatchRecords(ev.Requests, familyByTitle(ev.Tabs))
	an := analyzeSort(recs, ev.After.Tabs, ev.Tabs)
	coalesced := map[string][]int{}
	for _, c := range an.Coalesced {
		coalesced[c.Name] = c.Batches
	}
	if !slices.Equal(coalesced["Cooking"], []int{1, 2, 3}) || !slices.Equal(coalesced["Python"], []int{1, 3}) || coalesced["Python Tutorials"] != nil {
		t.Fatalf("coalesced = %v", coalesced)
	}
	var split []string
	for _, f := range an.Families {
		if f.Split {
			split = append(split, f.Family)
		}
	}
	if !slices.Equal(split, []string{"Python"}) {
		t.Fatalf("split families = %v", split)
	}
}

func TestEvalSortBatchingStructuralAssertions(t *testing.T) {
	tabs := fixtureTabs(0)
	pass := &ScenarioReport{}
	evalSortBatching(pass, fakeSort(tabs, 50, splitPython))
	for _, a := range pass.Assertions {
		if !a.Passed {
			t.Errorf("clean run: %s failed: %s", a.Name, a.Detail)
		}
	}
	failing := map[string]func(*sortEvidence){
		"sort_batching_one_in_flight":       func(e *sortEvidence) { e.MaxInFlight = 2 },
		"sort_batching_request_count":       func(e *sortEvidence) { e.Requests = e.Requests[:2] },
		"sort_batching_each_tab_once":       func(e *sortEvidence) { e.After.Tabs = e.After.Tabs[1:] },
		"sort_batching_group_names_unique":  func(e *sortEvidence) { e.After.Groups = append(e.After.Groups, "cooking ") },
		"sort_batching_same_name_coalesced": func(e *sortEvidence) { e.After.Groups = append(e.After.Groups, "Travel") },
		"sort_batching_ungrouped_accounted": func(e *sortEvidence) { e.After.Tabs[0].Group = "" },
		"sort_batching_ollama_replies":      func(e *sortEvidence) { e.Requests[0].Status = 500 },
		"sort_batching_merge_bounded":       func(e *sortEvidence) { e.Requests[1].Categories = append(e.Requests[1].Categories, "Foreign") },
		"sort_batching_batch_contents": func(e *sortEvidence) {
			e.Requests[0].Tabs[0], e.Requests[2].Tabs[0] = e.Requests[2].Tabs[0], e.Requests[0].Tabs[0]
		},
	}
	for name, mutate := range failing {
		ev := fakeSort(tabs, 50, splitPython)
		mutate(&ev)
		r := &ScenarioReport{}
		evalSortBatching(r, ev)
		if !slices.ContainsFunc(r.Assertions, func(a AssertionResult) bool { return a.Name == name && !a.Passed }) {
			t.Errorf("%s should fail for mutated evidence", name)
		}
	}
}

func TestSkippedTabsMayStayUngrouped(t *testing.T) {
	skipOne := func(tab seedTab, _ int) string {
		if tab.Title == "Rust docs: cargo workspaces" {
			return "skipped"
		}
		return tab.Family
	}
	r := &ScenarioReport{}
	evalSortBatching(r, fakeSort(fixtureTabs(0), 50, skipOne))
	if !r.AllPassed() {
		t.Fatalf("a model-skipped ungrouped tab must be accounted for: %+v", r.Assertions)
	}
}

func TestBuildAnnotationHighlightsCoalescedAndSplit(t *testing.T) {
	ev := fakeSort(fixtureTabs(0), 50, splitPython)
	recs := buildBatchRecords(ev.Requests, familyByTitle(ev.Tabs))
	s := sortBatchSummary{Model: "m", BatchSize: 50, TabTotal: 120, Batches: recs, LiveGroups: liveTally(ev.After.Tabs), Analysis: analyzeSort(recs, ev.After.Tabs, ev.Tabs)}
	an := buildAnnotation(s)
	if len(an.Columns) != 3 || len(an.Legend) != 8 {
		t.Fatalf("columns=%d legend=%d", len(an.Columns), len(an.Legend))
	}
	var notes []string
	for _, l := range an.Columns[1].Lines {
		if l.Kind == lineNote {
			notes = append(notes, l.Text)
		}
	}
	if !slices.Contains(notes, "-> also in batch 1, 3: coalesced into one group") {
		t.Fatalf("batch 2 notes = %v", notes)
	}
	if !strings.Contains(an.Split[0].Text, "1 of 8") || !an.Split[1].Flag || !strings.HasPrefix(an.Split[1].Text, "Python (15 tabs): Python x9 | Python Tutorials x6") {
		t.Fatalf("split section = %+v", an.Split[:2])
	}
	if !strings.Contains(strings.Join(an.Summary, " "), "[50 50 20]") {
		t.Fatalf("summary = %v", an.Summary)
	}
	joined := strings.Join(panelArgs(an), " ")
	if strings.ContainsAny(joined, "\u2013\u2014") {
		t.Fatal("annotation must not contain en or em dashes")
	}
}

func TestWrapTextAndCutTitle(t *testing.T) {
	got := wrapText("alpha beta gamma delta", 11)
	if !slices.Equal(got, []string{"alpha beta", "    gamma", "    delta"}) {
		t.Fatalf("wrap = %q", got)
	}
	if long := strings.Repeat("x", 80); len([]rune(cutTitle(long))) != annotTitleCut || !strings.HasSuffix(cutTitle(long), "...") {
		t.Fatal("long titles must be cut with an ellipsis")
	}
	if drawn := drawText(nil, "f", "c", 1, 2, "100% sure"); drawn[len(drawn)-1] != "100%% sure" {
		t.Fatalf("percent must be escaped for magick, got %q", drawn[len(drawn)-1])
	}
}

func TestSortOptionsFromFlagsAndPrefs(t *testing.T) {
	if o := sortOptionsFrom(cliConfig{}); o.Tabs != 0 || o.batchSize() != 50 {
		t.Fatalf("defaults = %+v", o)
	}
	for _, v := range []any{"5", 5} {
		o := sortOptionsFrom(cliConfig{sortTabs: 12, prefs: PrefMapFlag{sortBatchPref: v}})
		if o.Tabs != 12 || o.batchSize() != 5 {
			t.Fatalf("pref %v -> %+v", v, o)
		}
	}
}

func TestScenarioIsOptInOnly(t *testing.T) {
	if !isSupportedScenario(scenarioSortBatching) || parseDefaultScenario(t) == scenarioSortBatching {
		t.Fatal("sort-batching must be selectable but never the default scenario")
	}
}

func parseDefaultScenario(t *testing.T) string {
	t.Helper()
	cfg, err := parseCLI(nil)
	if err != nil {
		t.Fatal(err)
	}
	return cfg.scenario
}
