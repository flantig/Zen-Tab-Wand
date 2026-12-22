package main

import (
	"fmt"
	"slices"
	"strings"
)

// Batch records and result analysis built from the recording proxy log and the live tab state.

type groupCount struct {
	Name  string `json:"name"`
	Count int    `json:"count"`
}

// batchTab is one prompt tab with the model's raw answer and the group name after the
// per-batch merge pass renamed it (empty when the model skipped the tab).
type batchTab struct {
	Index  int    `json:"index"`
	Host   string `json:"host"`
	Title  string `json:"title"`
	Family string `json:"family"`
	Answer string `json:"answer"`
	Group  string `json:"group"`
}

type mergeRecord struct {
	Request    int               `json:"request"`
	Categories []string          `json:"categories"`
	Renames    map[string]string `json:"renames,omitempty"`
}

// batchRecord is one classification request, the groups the model put its tabs in, and the
// merge calls that followed it.
type batchRecord struct {
	Batch     int           `json:"batch"`
	Request   int           `json:"request"`
	Kind      string        `json:"kind"`
	ElapsedMs int64         `json:"elapsedMs"`
	Tabs      []batchTab    `json:"tabs"`
	Groups    []groupCount  `json:"groups"`
	Skipped   int           `json:"skipped"`
	Merges    []mergeRecord `json:"merges"`
}

// coalescedGroup is a group name proposed by several batches that must end up as one live group.
type coalescedGroup struct {
	Name       string `json:"name"`
	Batches    []int  `json:"batches"`
	Tabs       int    `json:"tabs"`
	LiveGroups int    `json:"liveGroups"`
}

// familyOutcome shows where one seed topic family ended up; Split marks families spread over
// two or more differently named live groups.
type familyOutcome struct {
	Family    string       `json:"family"`
	Tabs      int          `json:"tabs"`
	Groups    []groupCount `json:"groups"`
	Ungrouped int          `json:"ungrouped"`
	Split     bool         `json:"split"`
}

type sortAnalysis struct {
	Coalesced []coalescedGroup `json:"coalesced"`
	Families  []familyOutcome  `json:"families"`
}

type sortBatchSummary struct {
	Model      string        `json:"model"`
	BatchSize  int           `json:"batchSize"`
	TabTotal   int           `json:"tabTotal"`
	Batches    []batchRecord `json:"batches"`
	LiveGroups []groupCount  `json:"liveGroups"`
	Analysis   sortAnalysis  `json:"analysis"`
}

func batchCount(total, size int) int { return (total + size - 1) / size }

func countClassify(reqs []proxyRequest) int {
	n := 0
	for _, r := range reqs {
		if r.isClassification() {
			n++
		}
	}
	return n
}

func mapSlice[T, U any](items []T, f func(T) U) []U {
	out := make([]U, len(items))
	for i, it := range items {
		out[i] = f(it)
	}
	return out
}

// nameKey normalizes a group name the way the extension coalesces same-name groups.
func nameKey(name string) string { return strings.ToLower(strings.TrimSpace(name)) }

func isSkipAnswer(answer string) bool {
	switch nameKey(answer) {
	case "", "skipped", "none":
		return true
	}
	return false
}

// applyMerges renames a raw answer through the merge responses of its batch, in order.
func applyMerges(answer string, merges []proxyRequest) string {
	name := strings.TrimSpace(answer)
	for _, m := range merges {
		for from, to := range m.MergeMap {
			if nameKey(from) == nameKey(name) && !isSkipAnswer(to) {
				name = strings.TrimSpace(to)
				break
			}
		}
	}
	return name
}

// tally counts names in first-seen order.
func tally(names []string) []groupCount {
	var out []groupCount
	for _, n := range names {
		i := slices.IndexFunc(out, func(g groupCount) bool { return nameKey(g.Name) == nameKey(n) })
		if i < 0 {
			out = append(out, groupCount{Name: n})
			i = len(out) - 1
		}
		out[i].Count++
	}
	return out
}

// buildBatchRecords groups the recorded requests: each classification opens a batch and the
// merge requests that follow attach to it.
func buildBatchRecords(reqs []proxyRequest, families map[string]string) []batchRecord {
	var out []batchRecord
	var merges [][]proxyRequest
	for _, r := range reqs {
		switch {
		case r.isClassification():
			out = append(out, batchRecord{Batch: len(out) + 1, Request: r.Seq, Kind: r.Kind, ElapsedMs: r.ElapsedMs, Tabs: mapSlice(r.Tabs, func(t promptTab) batchTab {
				return batchTab{Index: t.Index, Host: t.Host, Title: t.Title, Family: families[t.Title], Answer: t.Group}
			})})
			merges = append(merges, nil)
		case r.Kind == kindMerge && len(out) > 0:
			merges[len(out)-1] = append(merges[len(out)-1], r)
			out[len(out)-1].Merges = append(out[len(out)-1].Merges, mergeRecord{Request: r.Seq, Categories: r.Categories, Renames: renamesOf(r)})
		}
	}
	for i := range out {
		var names []string
		for j := range out[i].Tabs {
			t := &out[i].Tabs[j]
			if isSkipAnswer(t.Answer) {
				out[i].Skipped++
				continue
			}
			t.Group = applyMerges(t.Answer, merges[i])
			names = append(names, t.Group)
		}
		out[i].Groups = tally(names)
	}
	return out
}

// renamesOf lists the merge-response entries that changed a category name.
func renamesOf(r proxyRequest) map[string]string {
	out := map[string]string{}
	for from, to := range r.MergeMap {
		if nameKey(from) != nameKey(to) && !isSkipAnswer(to) {
			out[from] = to
		}
	}
	return out
}

// mergeBounded checks every merge request only names categories its own batch proposed, so no
// merge call ever spans the whole input.
func mergeBounded(recs []batchRecord) (bool, string) {
	merges := 0
	for _, rec := range recs {
		own := map[string]bool{}
		for _, t := range rec.Tabs {
			own[nameKey(t.Answer)] = true
		}
		for _, m := range rec.Merges {
			merges++
			for _, name := range m.Categories {
				if !own[nameKey(name)] {
					return false, fmt.Sprintf("merge request %d names %q, not proposed by batch %d", m.Request, name, rec.Batch)
				}
			}
		}
	}
	return true, fmt.Sprintf("%d merge request(s), each limited to its own batch's categories", merges)
}

// liveTally counts tabs per live group label in first-seen order.
func liveTally(tabs []probeTab) []groupCount {
	var names []string
	for _, t := range tabs {
		if t.Group != "" {
			names = append(names, t.Group)
		}
	}
	return tally(names)
}

// analyzeSort derives, from the real results only, which groups spanned several batches and how
// each seed topic family was split across live groups.
func analyzeSort(recs []batchRecord, after []probeTab, tabs []seedTab) sortAnalysis {
	var an sortAnalysis
	type span struct {
		name    string
		batches []int
		tabs    int
	}
	var spans []*span
	for _, rec := range recs {
		for _, g := range rec.Groups {
			i := slices.IndexFunc(spans, func(s *span) bool { return nameKey(s.name) == nameKey(g.Name) })
			if i < 0 {
				spans = append(spans, &span{name: g.Name})
				i = len(spans) - 1
			}
			spans[i].batches = append(spans[i].batches, rec.Batch)
			spans[i].tabs += g.Count
		}
	}
	live := liveTally(after)
	for _, s := range spans {
		if len(s.batches) < 2 {
			continue
		}
		liveGroups := 0
		if i := slices.IndexFunc(live, func(g groupCount) bool { return nameKey(g.Name) == nameKey(s.name) }); i >= 0 {
			liveGroups = 1
		}
		an.Coalesced = append(an.Coalesced, coalescedGroup{Name: s.name, Batches: s.batches, Tabs: s.tabs, LiveGroups: liveGroups})
	}
	an.Families = familyOutcomes(after, tabs)
	return an
}

func familyOutcomes(after []probeTab, tabs []seedTab) []familyOutcome {
	fam := familyByTitle(tabs)
	var order []string
	for _, t := range tabs {
		if !slices.Contains(order, t.Family) {
			order = append(order, t.Family)
		}
	}
	out := make([]familyOutcome, 0, len(order))
	for _, f := range order {
		var names []string
		fo := familyOutcome{Family: f}
		for _, t := range after {
			if fam[t.Title] != f {
				continue
			}
			fo.Tabs++
			if t.Group == "" {
				fo.Ungrouped++
			} else {
				names = append(names, t.Group)
			}
		}
		fo.Groups = tally(names)
		fo.Split = len(fo.Groups) >= 2
		out = append(out, fo)
	}
	return out
}

// skippedTitles lists titles the model skipped (or never answered) in its classifications.
func skippedTitles(recs []batchRecord) map[string]bool {
	out := map[string]bool{}
	for _, rec := range recs {
		for _, t := range rec.Tabs {
			if isSkipAnswer(t.Answer) {
				out[t.Title] = true
			}
		}
	}
	return out
}
