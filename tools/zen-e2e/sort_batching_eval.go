package main

import (
	"fmt"
	"slices"
	"strings"
)

// sortEvidence is everything the sort-batching assertions look at: the fixture, what the real
// Ollama saw and answered (via the recording proxy), and the Zen tab state before and after.
type sortEvidence struct {
	Tabs        []seedTab
	BatchSize   int
	Requests    []proxyRequest
	MaxInFlight int
	Before      sortProbe
	After       sortProbe
}

// missingTitles counts fixture titles not yet present among the eligible tabs.
func missingTitles(want []seedTab, have []probeTab) int {
	loaded := map[string]bool{}
	for _, t := range have {
		loaded[t.Title] = true
	}
	n := 0
	for _, t := range want {
		if !loaded[t.Title] {
			n++
		}
	}
	return n
}

func unexpectedKind(r proxyRequest) bool {
	return r.Kind != kindUnified && r.Kind != kindFresh && r.Kind != kindMerge
}

func batchTitlesMatch(recs []batchRecord, planned [][]seedTab) bool {
	if len(recs) != len(planned) {
		return false
	}
	for i, rec := range recs {
		got := mapSlice(rec.Tabs, func(t batchTab) string { return t.Title })
		want := mapSlice(planned[i], func(t seedTab) string { return t.Title })
		slices.Sort(got) // the extension sorts tabs by host and title inside each batch
		slices.Sort(want)
		if !slices.Equal(got, want) {
			return false
		}
	}
	return true
}

func repliesOK(reqs []proxyRequest) (bool, string) {
	bad := 0
	for _, r := range reqs {
		if r.Status != 200 || r.Error != "" || r.Response == "" {
			bad++
		}
	}
	return bad == 0, fmt.Sprintf("%d generate request(s), %d without a clean 200 reply", len(reqs), bad)
}

// evalSortBatching records the structural assertions from the collected evidence. Nothing here
// depends on which group names the model chose.
func evalSortBatching(r *ScenarioReport, ev sortEvidence) {
	recs := buildBatchRecords(ev.Requests, familyByTitle(ev.Tabs))
	total := len(ev.Tabs)
	wantBatches := batchCount(total, ev.BatchSize)
	r.record("sort_batching_tabs_eligible", len(ev.Before.Tabs) == total, fmt.Sprintf("eligible tabs before sort=%d (want %d)", len(ev.Before.Tabs), total))
	r.record("sort_batching_request_count", len(recs) == wantBatches, fmt.Sprintf("classification requests=%d (want ceil(%d/%d)=%d)", len(recs), total, ev.BatchSize, wantBatches))
	planned := planBatches(ev.Tabs, ev.BatchSize)
	sizes := mapSlice(planned, func(b []seedTab) int { return len(b) })
	got := mapSlice(recs, func(b batchRecord) int { return len(b.Tabs) })
	r.record("sort_batching_batch_sizes", slices.Equal(got, sizes), fmt.Sprintf("prompt tab counts=%v (want %v)", got, sizes))
	r.record("sort_batching_batch_contents", batchTitlesMatch(recs, planned), "each prompt holds the planned consecutive slice of the tab strip, every tab in exactly one batch")
	r.record("sort_batching_one_in_flight", ev.MaxInFlight == 1, fmt.Sprintf("max concurrent generate requests=%d", ev.MaxInFlight))
	ok, detail := repliesOK(ev.Requests)
	r.record("sort_batching_ollama_replies", ok && !slices.ContainsFunc(ev.Requests, unexpectedKind), detail)
	ok, detail = mergeBounded(recs)
	r.record("sort_batching_merge_bounded", ok, detail)
	evalSortOutcome(r, ev, recs)
}

// evalSortOutcome checks the live tab state: every tab accounted for exactly once, skipped tabs
// are the only ones left ungrouped, and same-name groups coalesced into one live group.
func evalSortOutcome(r *ScenarioReport, ev sortEvidence, recs []batchRecord) {
	after := ev.After
	titles := mapSlice(after.Tabs, func(t probeTab) string { return t.Title })
	slices.Sort(titles)
	want := mapSlice(ev.Tabs, func(t seedTab) string { return t.Title })
	slices.Sort(want)
	r.record("sort_batching_each_tab_once", slices.Equal(titles, want), fmt.Sprintf("tabs after=%d (want %d), each fixture title exactly once", len(titles), len(want)))
	skipped := skippedTitles(recs)
	var stray []string
	for _, t := range after.Tabs {
		if t.Group == "" && !skipped[t.Title] {
			stray = append(stray, t.Title)
		}
	}
	r.record("sort_batching_ungrouped_accounted", len(stray) == 0, fmt.Sprintf("model skipped %d tab(s); ungrouped tabs the model did not skip: %v", len(skipped), stray))
	labels := mapSlice(after.Groups, nameKey)
	slices.Sort(labels)
	dupes := len(labels) - len(slices.Compact(slices.Clone(labels)))
	r.record("sort_batching_group_names_unique", dupes == 0, fmt.Sprintf("%d live group(s), %d duplicate normalized name(s)", len(labels), dupes))
	an := analyzeSort(recs, after.Tabs, ev.Tabs)
	coalesced := true
	var spans []string
	for _, c := range an.Coalesced {
		live := countLabel(after.Groups, c.Name)
		coalesced = coalesced && live == 1
		spans = append(spans, fmt.Sprintf("%s (batches %v, %d live group)", c.Name, c.Batches, live))
	}
	r.record("sort_batching_same_name_coalesced", coalesced, fmt.Sprintf("%d group name(s) spanned several batches: %s", len(an.Coalesced), strings.Join(spans, "; ")))
}

func countLabel(labels []string, name string) int {
	n := 0
	for _, l := range labels {
		if nameKey(l) == nameKey(name) {
			n++
		}
	}
	return n
}
