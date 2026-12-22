package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

const (
	annotBg        = "#18181b"
	annotText      = "#f4f4f5"
	annotMuted     = "#a1a1aa"
	annotFlag      = "#fb923c"
	annotCoalesce  = "#4ade80"
	annotFont      = "DejaVu-Sans"
	annotFontBold  = "DejaVu-Sans-Bold"
	annotPoint     = 13
	annotLineH     = 19
	annotColW      = 470
	annotMargin    = 18
	annotHeadH     = 128
	annotTitleCut  = 47
	annotLabelH    = 40
	annotCharW     = 8
	annotFlagInset = 4
)

var annotPalette = []string{"#60a5fa", "#f472b6", "#facc15", "#c084fc", "#2dd4bf", "#f87171", "#a3e635", "#38bdf8", "#fbbf24", "#818cf8"}

const (
	lineGroup = iota
	lineTab
	lineNote
	lineFamily
	lineHeading
)

// annotLine is one row of an annotation column. Family picks a tab row's color; Color overrides
// it; Flag draws the highlight box around the row.
type annotLine struct {
	Kind   int
	Text   string
	Family string
	Color  string
	Flag   bool
}

type annotColumn struct {
	Title string
	Lines []annotLine
}

// annotation is everything the batch panel draws: one column per batch plus a closing section
// about topic families that ended up in differently named groups.
type annotation struct {
	Columns []annotColumn
	Split   []annotLine
	Summary []string
	Legend  []string // family names in palette order
}

func cutTitle(s string) string {
	r := []rune(s)
	if len(r) <= annotTitleCut {
		return s
	}
	return string(r[:annotTitleCut-3]) + "..."
}

// coalescedNote describes the other batches that proposed the same group name, or "".
func coalescedNote(name string, batch int, coalesced []coalescedGroup) string {
	for _, c := range coalesced {
		if nameKey(c.Name) != nameKey(name) {
			continue
		}
		var others []string
		for _, b := range c.Batches {
			if b != batch {
				others = append(others, strconv.Itoa(b))
			}
		}
		return fmt.Sprintf("-> also in batch %s: coalesced into one group", strings.Join(others, ", "))
	}
	return ""
}

// wrapText splits s at spaces into lines of at most width characters; continuation lines are
// indented four spaces.
func wrapText(s string, width int) []string {
	var lines []string
	cur := ""
	for _, w := range strings.Fields(s) {
		switch {
		case cur == "":
			cur = w
		case len(cur)+1+len(w) > width:
			lines = append(lines, cur)
			cur = "    " + w
		default:
			cur += " " + w
		}
	}
	if cur != "" {
		lines = append(lines, cur)
	}
	return lines
}

// familyLine renders "Family (n tabs): Group a x3 | Group b x2 | ungrouped x1".
func familyLine(f familyOutcome) string {
	parts := mapSlice(f.Groups, func(g groupCount) string { return fmt.Sprintf("%s x%d", g.Name, g.Count) })
	if f.Ungrouped > 0 {
		parts = append(parts, fmt.Sprintf("ungrouped x%d", f.Ungrouped))
	}
	return fmt.Sprintf("%s (%s): %s", f.Family, plural(f.Tabs, "tab"), strings.Join(parts, " | "))
}

// buildAnnotation derives the panel content from the real results: per-batch groups with the
// tab titles the model put in them, coalesced-name notes, and the split topic families.
func buildAnnotation(s sortBatchSummary) annotation {
	var an annotation
	for _, f := range s.Analysis.Families {
		an.Legend = append(an.Legend, f.Family)
	}
	for _, rec := range s.Batches {
		col := annotColumn{Title: fmt.Sprintf("Batch %d: request %d, %d tabs, %.0fs", rec.Batch, rec.Request, len(rec.Tabs), float64(rec.ElapsedMs)/1000)}
		for _, g := range rec.Groups {
			col.Lines = append(col.Lines, annotLine{Kind: lineGroup, Text: fmt.Sprintf("%s (%d)", g.Name, g.Count), Color: annotText})
			if note := coalescedNote(g.Name, rec.Batch, s.Analysis.Coalesced); note != "" {
				col.Lines = append(col.Lines, annotLine{Kind: lineNote, Text: note, Color: annotCoalesce})
			}
			for _, t := range rec.Tabs {
				if t.Group != "" && nameKey(t.Group) == nameKey(g.Name) {
					col.Lines = append(col.Lines, annotLine{Kind: lineTab, Text: cutTitle(t.Title), Family: t.Family})
				}
			}
		}
		if rec.Skipped > 0 {
			col.Lines = append(col.Lines, annotLine{Kind: lineGroup, Text: fmt.Sprintf("(skipped by model: %d)", rec.Skipped), Color: annotMuted})
			for _, t := range rec.Tabs {
				if t.Group == "" {
					col.Lines = append(col.Lines, annotLine{Kind: lineTab, Text: cutTitle(t.Title), Family: t.Family})
				}
			}
		}
		an.Columns = append(an.Columns, col)
	}
	an.Split = splitSection(s, annotColW*max(len(an.Columns), 1)/annotCharW)
	an.Summary = summaryLines(s)
	return an
}

// splitSection lists every seed family with where it ended up, flagging the split ones.
func splitSection(s sortBatchSummary, width int) []annotLine {
	var split, whole []familyOutcome
	for _, f := range s.Analysis.Families {
		if f.Split {
			split = append(split, f)
		} else {
			whole = append(whole, f)
		}
	}
	lines := []annotLine{{Kind: lineHeading, Text: fmt.Sprintf("Topic families that ended up in 2+ differently named groups: %d of %d", len(split), len(s.Analysis.Families)), Color: annotFlag}}
	for _, f := range split {
		for _, l := range wrapText(familyLine(f), width) {
			lines = append(lines, annotLine{Kind: lineFamily, Text: l, Family: f.Family, Flag: true})
		}
	}
	if len(whole) > 0 {
		lines = append(lines, annotLine{Kind: lineHeading, Text: "Families that stayed in a single group", Color: annotMuted})
		for _, f := range whole {
			for _, l := range wrapText(familyLine(f), width) {
				lines = append(lines, annotLine{Kind: lineFamily, Text: l, Family: f.Family})
			}
		}
	}
	return lines
}

// summaryLines are the headline facts printed above the batch columns.
func summaryLines(s sortBatchSummary) []string {
	sizes := mapSlice(s.Batches, func(b batchRecord) int { return len(b.Tabs) })
	return []string{
		fmt.Sprintf("Real Ollama model %s, batch size %d: %d tabs -> %d classification requests of %v tabs, one at a time", s.Model, s.BatchSize, s.TabTotal, len(s.Batches), sizes),
		fmt.Sprintf("Group names proposed by several batches and coalesced into one group each: %d (green notes below)", len(s.Analysis.Coalesced)),
		"Tab color = seed topic family (known to the test, never sent to the model). Orange box = family split across groups.",
	}
}

func familyColors(legend []string) map[string]string {
	out := map[string]string{}
	for i, f := range legend {
		out[f] = annotPalette[i%len(annotPalette)]
	}
	return out
}

func columnHeight(col annotColumn) int { return (len(col.Lines) + 2) * annotLineH }

func panelColumnsHeight(an annotation) int {
	tallest := 0
	for _, c := range an.Columns {
		tallest = max(tallest, columnHeight(c))
	}
	return tallest
}

// panelSize is the batch panel's pixel size for the annotation.
func panelSize(an annotation) (int, int) {
	return annotMargin*2 + len(an.Columns)*annotColW, annotHeadH + panelColumnsHeight(an) + (len(an.Split)+1)*annotLineH + annotMargin
}

func drawText(args []string, font, fill string, x, y int, text string) []string {
	return append(args, "-font", font, "-fill", fill, "-annotate", fmt.Sprintf("+%d+%d", x, y), sanitizeLabel(text))
}

// panelArgs builds the magick argument list that draws the summary, legend, columns, and the
// split-family section.
func panelArgs(an annotation) []string {
	w, h := panelSize(an)
	colors := familyColors(an.Legend)
	args := []string{"-size", fmt.Sprintf("%dx%d", w, h), "xc:" + annotBg, "-gravity", "NorthWest", "-pointsize", strconv.Itoa(annotPoint), "-stroke", "none"}
	for i, line := range an.Summary {
		args = drawText(args, annotFont, annotText, annotMargin, annotMargin+i*(annotLineH+3), line)
	}
	x := annotMargin
	for _, f := range an.Legend {
		args = drawText(args, annotFontBold, colors[f], x, annotMargin+3*(annotLineH+3), f)
		x += (len(f) + 2) * annotCharW
	}
	for ci, col := range an.Columns {
		cx := annotMargin + ci*annotColW
		args = drawText(args, annotFontBold, annotText, cx, annotHeadH-annotLineH-4, col.Title)
		for li, line := range col.Lines {
			args = appendLine(args, line, colors, cx, annotHeadH+li*annotLineH, w-annotMargin)
		}
	}
	top := annotHeadH + panelColumnsHeight(an) + annotLineH
	for li, line := range an.Split {
		args = appendLine(args, line, colors, annotMargin, top+li*annotLineH, w-annotMargin)
	}
	return args
}

func appendLine(args []string, line annotLine, colors map[string]string, x, y, right int) []string {
	if line.Flag {
		args = append(args, "-fill", "none", "-stroke", annotFlag, "-strokewidth", "1", "-draw",
			fmt.Sprintf("rectangle %d,%d %d,%d", x-annotFlagInset, y-1, right, y+annotLineH-2), "-stroke", "none")
	}
	color := line.Color
	if color == "" {
		color = colors[line.Family]
	}
	switch line.Kind {
	case lineGroup, lineHeading:
		return drawText(args, annotFontBold, color, x, y, line.Text)
	case lineNote, lineTab:
		return drawText(args, annotFont, color, x+annotCharW*2, y, line.Text)
	default:
		return drawText(args, annotFont, color, x, y, line.Text)
	}
}

func runMagick(ctx context.Context, what string, args ...string) error {
	if out, err := exec.CommandContext(ctx, "magick", args...).CombinedOutput(); err != nil {
		return fmt.Errorf("magick %s: %w: %s", what, err, strings.TrimSpace(string(out)))
	}
	return nil
}

// labelPanel adds a caption strip above an image.
func labelPanel(ctx context.Context, in, out, caption string) error {
	return runMagick(ctx, "label "+filepath.Base(in), in, "-bordercolor", annotBg, "-border", "8", "-background", annotBg,
		"-gravity", "North", "-splice", "0x"+strconv.Itoa(annotLabelH), "-font", annotFontBold, "-pointsize", "18",
		"-fill", annotText, "-annotate", "+0+10", sanitizeLabel(caption), out)
}

// renderSortComposite writes the before | after | batches composite PNG.
func renderSortComposite(ctx context.Context, before, after, out string, s sortBatchSummary) error {
	tmp, err := os.MkdirTemp("", "zen-e2e-sort-*")
	if err != nil {
		return fmt.Errorf("create temp dir: %w", err)
	}
	defer func() { _ = os.RemoveAll(tmp) }()
	an := buildAnnotation(s)
	steps := []struct {
		name string
		run  func(path string) error
	}{
		{"before.png", func(p string) error {
			return labelPanel(ctx, before, p, fmt.Sprintf("BEFORE: %d tabs in one flat list", s.TabTotal))
		}},
		{"after.png", func(p string) error {
			return labelPanel(ctx, after, p, fmt.Sprintf("AFTER: %d groups", len(s.LiveGroups)))
		}},
		{"batches.png", func(p string) error {
			return runMagick(ctx, "batch panel", append(panelArgs(an), p)...)
		}},
	}
	var paths []string
	for _, st := range steps {
		p := filepath.Join(tmp, st.name)
		if err := st.run(p); err != nil {
			return err
		}
		paths = append(paths, p)
	}
	args := slices.Concat(paths, []string{"-background", annotBg, "-gravity", "North", "+append", out})
	return runMagick(ctx, "composite", args...)
}

func plural(n int, noun string) string {
	if n == 1 {
		return "1 " + noun
	}
	return fmt.Sprintf("%d %ss", n, noun)
}
