package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

//go:embed js/recorder.js
var recorderJS string

// FrameMeta records metadata for a single PNG frame captured by the in-chrome recorder.
type FrameMeta struct {
	File  string  `json:"file"`
	TMs   float64 `json:"tMs"`
	Phase string  `json:"phase"`
}

// Recording holds ordered frame metadata from one capture session.
type Recording struct {
	Frames []FrameMeta
}

// StartRecorder initializes the in-chrome drawSnapshot capture loop on selector.
func StartRecorder(ctx context.Context, c *MarionetteClient, selector, framesDir, bgColor string) error {
	payload := map[string]string{
		"selector":  selector,
		"framesDir": framesDir,
		"bgColor":   bgColor,
	}
	raw, err := c.ExecuteAsyncScript(ctx, recorderJS, []any{"start", payload})
	if err != nil {
		return fmt.Errorf("start recorder: %w", err)
	}
	var resp struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return fmt.Errorf("decode start recorder response: %w", err)
	}
	if !resp.OK || resp.Error != "" {
		return fmt.Errorf("recorder failed to start: %s", resp.Error)
	}
	return nil
}

// MarkRecorder updates the phase label recorded for subsequent frames.
func MarkRecorder(ctx context.Context, c *MarionetteClient, phase string) error {
	raw, err := c.ExecuteScript(ctx, recorderJS, []any{"mark", phase})
	if err != nil {
		return fmt.Errorf("mark recorder phase %q: %w", phase, err)
	}
	var ok bool
	if err := json.Unmarshal(raw, &ok); err != nil || !ok {
		return fmt.Errorf("recorder not active when marking phase %q", phase)
	}
	return nil
}

// StopRecorder halts the rAF loop, awaits any inflight capture and pending writes, and returns
// frame metadata. If a transient capture error occurred after frames were written, both the
// partial Recording and the error are returned so artifacts can still be preserved.
func StopRecorder(ctx context.Context, c *MarionetteClient) (*Recording, error) {
	raw, err := c.ExecuteAsyncScript(ctx, recorderJS, []any{"stop", nil})
	if err != nil {
		return nil, fmt.Errorf("stop recorder: %w", err)
	}
	var resp struct {
		OK     bool        `json:"ok"`
		Error  string      `json:"error"`
		Frames []FrameMeta `json:"frames"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return nil, fmt.Errorf("decode stop recorder response: %w", err)
	}
	var rec *Recording
	if len(resp.Frames) > 0 {
		rec = &Recording{Frames: resp.Frames}
	}
	if !resp.OK {
		return rec, fmt.Errorf("recorder reported error: %s", resp.Error)
	}
	if rec == nil {
		rec = &Recording{}
	}
	return rec, nil
}

// escapeConcatPath escapes single quotes for ffmpeg concat demuxer file lines.
func escapeConcatPath(path string) string {
	return strings.ReplaceAll(path, "'", "'\\''")
}

// BuildConcatManifest formats an ffconcat 1.0 demuxer script from ordered frame timestamps.
// Each file sets "option framerate 1000" so ffmpeg's image2 sub-demuxer uses a 1ms timebase
// instead of its default 25 fps (40ms) grid, preserving sub-40ms frame durations verbatim.
// Durations are clamped positive and the final frame path is repeated without a duration line
// so ffmpeg does not drop the last frame.
func BuildConcatManifest(frames []FrameMeta) (string, error) {
	if len(frames) == 0 {
		return "", errors.New("cannot build concat manifest with zero frames")
	}
	const minDurSec = 0.016
	const defaultTailDurSec = 0.050

	var b strings.Builder
	b.WriteString("ffconcat version 1.0\n")
	for i, f := range frames {
		dur := defaultTailDurSec
		if i+1 < len(frames) {
			delta := (frames[i+1].TMs - f.TMs) / 1000.0
			if math.IsNaN(delta) || math.IsInf(delta, 0) || delta < minDurSec {
				dur = minDurSec
			} else {
				dur = delta
			}
		}
		fmt.Fprintf(&b, "file '%s'\n", escapeConcatPath(f.File))
		b.WriteString("option framerate 1000\n")
		fmt.Fprintf(&b, "duration %.6f\n", dur)
	}
	// ffmpeg concat demuxer requires repeating the final file without a duration directive.
	fmt.Fprintf(&b, "file '%s'\n", escapeConcatPath(frames[len(frames)-1].File))
	b.WriteString("option framerate 1000\n")
	return b.String(), nil
}

// SampleKeyframes picks roughly target evenly spaced frames plus every phase transition frame.
// Output preserves chronological order and never contains duplicate indices.
func SampleKeyframes(frames []FrameMeta, target int) []FrameMeta {
	if len(frames) == 0 {
		return nil
	}
	if target <= 0 {
		target = 10
	}
	if len(frames) <= target {
		out := make([]FrameMeta, len(frames))
		copy(out, frames)
		return out
	}

	picked := make(map[int]bool, target+4)
	picked[0] = true
	picked[len(frames)-1] = true

	prevPhase := frames[0].Phase
	for i := 1; i < len(frames); i++ {
		if frames[i].Phase != prevPhase {
			picked[i] = true
			prevPhase = frames[i].Phase
		}
	}

	// Fill evenly across the timeline without exceeding target count.
	if len(picked) < target {
		step := float64(len(frames)-1) / float64(target-1)
		for k := 0; k < target && len(picked) < target; k++ {
			idx := int(math.Round(float64(k) * step))
			if idx >= 0 && idx < len(frames) {
				picked[idx] = true
			}
		}
	}

	var out []FrameMeta
	for i := 0; i < len(frames); i++ {
		if picked[i] {
			out = append(out, frames[i])
		}
	}
	return out
}

// AssembleMP4 encodes recorded PNG frames into a variable-frame-rate H.264 MP4.
// Combines per-file "option framerate 1000" in BuildConcatManifest with -fps_mode passthrough
// and -video_track_timescale 1000 so ffmpeg 8.1.3 preserves exact millisecond timestamps instead
// of snapping sub-40ms durations onto image2's default 25 fps grid. Disables B-frames (-bf 0)
// so packet PTS values stay strictly monotonic and MP4 muxer durations match wall-clock elapsed time.
func AssembleMP4(ctx context.Context, frames []FrameMeta, outPath string) error {
	manifest, err := BuildConcatManifest(frames)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
		return fmt.Errorf("create output dir: %w", err)
	}

	manifestPath := outPath + ".ffconcat.txt"
	if err := os.WriteFile(manifestPath, []byte(manifest), 0o600); err != nil {
		return fmt.Errorf("write concat manifest: %w", err)
	}
	defer func() { _ = os.Remove(manifestPath) }()

	args := []string{
		"-y",
		"-f", "concat",
		"-safe", "0",
		"-i", manifestPath,
		"-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2",
		"-fps_mode", "passthrough",
		"-video_track_timescale", "1000",
		"-c:v", "libx264",
		"-bf", "0",
		"-pix_fmt", "yuv420p",
		"-movflags", "+faststart",
		outPath,
	}
	cmd := exec.CommandContext(ctx, "ffmpeg", args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("ffmpeg failed: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

// BuildContactSheet uses ImageMagick 7 (magick) to render a labeled PNG grid of sampled keyframes.
// Each tile displays the frame timestamp (for example 150ms) and its sanitized phase label.
func BuildContactSheet(ctx context.Context, frames []FrameMeta, outPath string) error {
	selected := SampleKeyframes(frames, 12)
	if len(selected) == 0 {
		return errors.New("cannot build contact sheet with zero frames")
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
		return fmt.Errorf("create output dir: %w", err)
	}

	tileDir, err := os.MkdirTemp("", "zen-e2e-tiles-*")
	if err != nil {
		return fmt.Errorf("create temp tiles dir: %w", err)
	}
	defer func() { _ = os.RemoveAll(tileDir) }()

	tilePaths := make([]string, 0, len(selected))
	for i, f := range selected {
		label := fmt.Sprintf("%.0fms | %s", f.TMs, sanitizeLabel(f.Phase))
		tilePath := filepath.Join(tileDir, fmt.Sprintf("tile-%02d.png", i))
		// Add vertical padding with -border rather than -splice under -gravity center
		// (center-gravity splice inserts blank rows straight through the middle of the text).
		args := []string{
			f.File,
			"-background", "#18181b",
			"-alpha", "remove",
			"-alpha", "off",
			"-bordercolor", "#3f3f46",
			"-border", "1",
			"(",
			"-background", "#18181b",
			"-fill", "#f4f4f5",
			"-pointsize", "12",
			"-gravity", "center",
			"label:" + label,
			"-bordercolor", "#18181b",
			"-border", "4x6",
			")",
			"-append",
			"-depth", "8",
			tilePath,
		}
		cmd := exec.CommandContext(ctx, "magick", args...)
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("magick tile %d failed: %w: %s", i, err, strings.TrimSpace(string(out)))
		}
		tilePaths = append(tilePaths, tilePath)
	}

	montageArgs := []string{"montage"}
	montageArgs = append(montageArgs, tilePaths...)
	montageArgs = append(montageArgs,
		"-tile", "4x",
		"-geometry", "+8+8",
		"-background", "#09090b",
		outPath,
	)
	cmd := exec.CommandContext(ctx, "magick", montageArgs...)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("magick montage failed: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

// sanitizeLabel normalizes phase text for ImageMagick label: arguments.
// Escapes '%' to disable format expansion and leading '@' to avoid file reads.
func sanitizeLabel(s string) string {
	s = strings.TrimSpace(strings.ReplaceAll(s, "\n", " "))
	if s == "" {
		return "unknown"
	}
	s = strings.ReplaceAll(s, "%", "%%")
	if strings.HasPrefix(s, "@") {
		s = `\` + s
	}
	return s
}
