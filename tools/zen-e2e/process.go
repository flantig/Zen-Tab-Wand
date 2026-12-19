//go:build linux

package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	// zenShutdownGrace is how long Close waits after SIGTERM before escalating to SIGKILL.
	zenShutdownGrace = 5 * time.Second
	// maxStderrTailBytes caps retained Zen stderr output to prevent unbounded growth.
	maxStderrTailBytes = 16 * 1024
)

// tailWriter is a concurrency-safe io.Writer retaining only the trailing max bytes.
// Writes larger than max keep only their trailing slice so memory stays strictly bounded.
type tailWriter struct {
	mu  sync.Mutex
	max int
	buf []byte
}

// newTailWriter returns a tailWriter that retains at most maxBytes of trailing output.
// A non-positive maxBytes disables retention and turns writes into no-ops.
func newTailWriter(maxBytes int) *tailWriter {
	return &tailWriter{max: maxBytes}
}

// Write appends p to the ring-like tail buffer, dropping oldest bytes beyond w.max.
// Always returns len(p), nil so callers writing stderr never block or fail on truncation.
func (w *tailWriter) Write(p []byte) (int, error) {
	if w.max <= 0 {
		return len(p), nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()

	if len(p) >= w.max {
		w.buf = append(w.buf[:0], p[len(p)-w.max:]...)
		return len(p), nil
	}
	overflow := len(w.buf) + len(p) - w.max
	if overflow > 0 {
		copy(w.buf, w.buf[overflow:])
		w.buf = w.buf[:len(w.buf)-overflow]
	}
	w.buf = append(w.buf, p...)
	return len(p), nil
}

// String returns a snapshot of the retained trailing bytes as a string.
func (w *tailWriter) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return string(w.buf)
}

// ZenConfig controls how the isolated Zen Browser child process is launched.
type ZenConfig struct {
	Binary     string
	ProfileDir string
	Headless   bool
}

// ZenProcess tracks a Zen Browser launched in its own process group so shutdown reaps children.
type ZenProcess struct {
	cmd       *exec.Cmd
	pid       int
	done      chan struct{}
	closeOnce sync.Once
	stderr    *tailWriter
}

// StartZen spawns Zen with MOZ_NO_REMOTE=1, Marionette enabled, and system access allowed.
// It uses Setpgid and Pdeathsig on a locked OS thread kept alive until Wait returns so
// child content processes cannot outlive this runner or receive spurious death signals.
func StartZen(cfg ZenConfig) (*ZenProcess, error) {
	args := []string{
		"--new-instance",
		"--profile", cfg.ProfileDir,
		"--marionette",
		"--browser",
	}
	if cfg.Headless {
		args = append(args, "--headless")
	}

	cmd := exec.Command(cfg.Binary, args...)
	// Zen 1.27b requires MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1 in the environment for chrome context.
	cmd.Env = append(
		os.Environ(),
		"MOZ_NO_REMOTE=1",
		"MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1",
	)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid:   true,
		Pdeathsig: syscall.SIGKILL,
	}

	proc := &ZenProcess{
		cmd:    cmd,
		done:   make(chan struct{}),
		stderr: newTailWriter(maxStderrTailBytes),
	}
	cmd.Stdout = io.Discard
	cmd.Stderr = proc.stderr
	// Bound Wait() after process exit so a surviving child holding stderr cannot hang shutdown.
	cmd.WaitDelay = time.Second

	type startResult struct {
		pid int
		err error
	}
	started := make(chan startResult, 1)
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()

		if err := cmd.Start(); err != nil {
			started <- startResult{err: err}
			return
		}
		pid := cmd.Process.Pid
		started <- startResult{pid: pid}
		// Keep this OS thread alive for the child's lifetime so Linux Pdeathsig
		// only fires when this runner actually exits.
		defer close(proc.done)
		_ = cmd.Wait()
	}()

	res := <-started
	if res.err != nil {
		return nil, fmt.Errorf("start zen (%s): %w", cfg.Binary, res.err)
	}
	proc.pid = res.pid
	return proc, nil
}

// Exited returns a channel closed as soon as the Zen parent process terminates.
func (p *ZenProcess) Exited() <-chan struct{} {
	return p.done
}

// StderrTail returns the trailing lines of buffered Zen stderr for failure diagnostics.
func (p *ZenProcess) StderrTail(maxLines int) string {
	trimmed := strings.TrimSpace(p.stderr.String())
	if trimmed == "" || maxLines <= 0 {
		return ""
	}
	lines := strings.Split(trimmed, "\n")
	if len(lines) > maxLines {
		lines = lines[len(lines)-maxLines:]
	}
	return strings.Join(lines, "\n")
}

// Close terminates Zen's process group with SIGTERM, escalates to SIGKILL after zenShutdownGrace,
// and always sends a final SIGKILL to the process group so orphaned content children cannot survive.
func (p *ZenProcess) Close() {
	p.closeOnce.Do(func() {
		if p.pid <= 0 {
			return
		}
		// Negative PID signals the entire process group created via Setpgid.
		_ = syscall.Kill(-p.pid, syscall.SIGTERM)

		timer := time.NewTimer(zenShutdownGrace)
		defer timer.Stop()
		select {
		case <-p.done:
		case <-timer.C:
			_ = syscall.Kill(-p.pid, syscall.SIGKILL)
			<-p.done
		}
		// Harmless ESRCH if the group already exited; reaps stragglers if parent crashed first.
		_ = syscall.Kill(-p.pid, syscall.SIGKILL)
	})
}
