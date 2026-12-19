package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"io"
	"math"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"
)

func TestEncodeDecodeFrameASCIIAndUTF8(t *testing.T) {
	cases := []struct {
		payload   string
		multibyte bool
	}{
		{payload: `{"ok":true}`, multibyte: false},
		{payload: `[0,1,"WebDriver:ExecuteScript",{"script":"return 'café 🌟 日本語';"}]`, multibyte: true},
		{payload: `{"emoji":"🪄","note":"plain hyphen - only"}`, multibyte: true},
	}
	for _, tc := range cases {
		encoded := encodeFrame([]byte(tc.payload))
		got, err := decodeFrame(bufio.NewReader(bytes.NewReader(encoded)))
		if err != nil {
			t.Fatalf("decodeFrame(%q) failed: %v", tc.payload, err)
		}
		if string(got) != tc.payload {
			t.Fatalf("round-trip mismatch:\ngot:  %q\nwant: %q", string(got), tc.payload)
		}
		// Verify prefix counts UTF-8 bytes rather than Unicode runes.
		prefix, _, ok := strings.Cut(string(encoded), ":")
		if !ok {
			t.Fatalf("missing colon in %q", string(encoded))
		}
		if tc.multibyte && len(tc.payload) <= utf8.RuneCountInString(tc.payload) {
			t.Fatalf("expected multibyte payload %q to have more bytes than runes", tc.payload)
		}
		if prefix != strconv.Itoa(len(tc.payload)) {
			t.Fatalf("length prefix %q != utf8 byte len %d", prefix, len(tc.payload))
		}
	}
}

type chunkedReader struct {
	data      []byte
	pos       int
	chunkSize int
}

func (r *chunkedReader) Read(p []byte) (int, error) {
	if r.pos >= len(r.data) {
		return 0, io.EOF
	}
	n := min(r.chunkSize, len(p), len(r.data)-r.pos)
	copy(p, r.data[r.pos:r.pos+n])
	r.pos += n
	return n, nil
}

func TestDecodeFramePartialChunks(t *testing.T) {
	payload := `{"applicationType":"gecko","marionetteProtocol":3}`
	frame := encodeFrame([]byte(payload))
	r := bufio.NewReader(&chunkedReader{data: frame, chunkSize: 3})
	got, err := decodeFrame(r)
	if err != nil {
		t.Fatalf("decodeFrame with chunked reader failed: %v", err)
	}
	if string(got) != payload {
		t.Fatalf("got %q, want %q", string(got), payload)
	}
}

func TestDecodeFrameMalformedErrors(t *testing.T) {
	badFrames := []string{
		"",
		":{}",
		"-5:hello",
		"12a:hello",
		"0:",
		"10:short",
		"999999999:x",
		"1234567890123:x",
		strings.Repeat("9", 1024),
	}
	for _, bf := range badFrames {
		if _, err := decodeFrame(bufio.NewReader(strings.NewReader(bf))); err == nil {
			t.Errorf("expected error for malformed frame %q, got nil", bf)
		}
	}
}

func newPipeClient(t *testing.T) (*MarionetteClient, net.Conn) {
	t.Helper()
	clientConn, serverConn := net.Pipe()
	t.Cleanup(func() {
		_ = clientConn.Close()
		_ = serverConn.Close()
	})
	return &MarionetteClient{
		conn:   clientConn,
		reader: bufio.NewReader(clientConn),
	}, serverConn
}

func TestSendCommandIDMismatchLatchesStickyError(t *testing.T) {
	client, server := newPipeClient(t)
	go func() {
		r := bufio.NewReader(server)
		_, err := decodeFrame(r)
		if err != nil {
			return
		}
		_, _ = server.Write(encodeFrame([]byte(`[1,99,null,{"value":1}]`)))
	}()

	_, err := client.sendCommand(context.Background(), "Test:Ping", nil)
	if err == nil || !strings.Contains(err.Error(), "mismatched") {
		t.Fatalf("expected mismatched id error, got %v", err)
	}
	// Subsequent calls must fail immediately with the latched sticky error.
	_, err2 := client.sendCommand(context.Background(), "Test:After", nil)
	if err2 == nil || err2.Error() != err.Error() {
		t.Fatalf("expected sticky error %q, got %v", err, err2)
	}
}

func TestSendCommandProtocolErrorKeepsStreamHealthy(t *testing.T) {
	client, server := newPipeClient(t)
	go func() {
		r := bufio.NewReader(server)
		for i := 1; i <= 2; i++ {
			if _, err := decodeFrame(r); err != nil {
				return
			}
			var resp string
			if i == 1 {
				resp = `[1,1,{"error":"javascript error","message":"boom","stacktrace":""},null]`
			} else {
				resp = `[1,2,null,{"value":"ok"}]`
			}
			_, _ = server.Write(encodeFrame([]byte(resp)))
		}
	}()

	_, err := client.sendCommand(context.Background(), "WebDriver:ExecuteScript", nil)
	var mErr *MarionetteError
	if !errors.As(err, &mErr) || mErr.Code != "javascript error" {
		t.Fatalf("expected *MarionetteError, got %v", err)
	}

	raw, err := client.ExecuteScript(context.Background(), "return 'ok';", nil)
	if err != nil {
		t.Fatalf("expected healthy stream after protocol error, got %v", err)
	}
	if string(raw) != `"ok"` {
		t.Fatalf("got %s, want \"ok\"", string(raw))
	}
}

func TestSendCommandIOErrorLatchesStickyAndClosedClient(t *testing.T) {
	client, server := newPipeClient(t)
	go func() {
		r := bufio.NewReader(server)
		_, _ = decodeFrame(r)
		_ = server.Close()
	}()

	_, err := client.sendCommand(context.Background(), "Test:EOF", nil)
	if err == nil {
		t.Fatal("expected I/O error when server closes")
	}
	if client.conn != nil {
		t.Fatal("expected client.conn to be closed and nil after I/O error")
	}
	_, err2 := client.sendCommand(context.Background(), "Test:Again", nil)
	if err2 == nil || err2.Error() != err.Error() {
		t.Fatalf("expected sticky error %q, got %v", err, err2)
	}

	closed := &MarionetteClient{}
	if _, err := closed.sendCommand(context.Background(), "Test:Closed", nil); err == nil {
		t.Fatal("expected error calling sendCommand on closed client")
	}
}

func TestSendCommandContextCancelUnblocksRead(t *testing.T) {
	client, server := newPipeClient(t)
	go func() {
		r := bufio.NewReader(server)
		_, _ = decodeFrame(r)
		// Intentionally never reply so context cancellation must unblock the read.
		time.Sleep(2 * time.Second)
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := client.sendCommand(ctx, "Test:Hang", nil)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded, got %v", err)
	}
	if time.Since(start) > 500*time.Millisecond {
		t.Fatalf("context cancel took too long: %s", time.Since(start))
	}
}

func TestSendCommandAlreadyCanceledLeavesClientUsable(t *testing.T) {
	client, server := newPipeClient(t)
	go func() {
		r := bufio.NewReader(server)
		raw, err := decodeFrame(r)
		if err != nil {
			return
		}
		var env []json.RawMessage
		if err := json.Unmarshal(raw, &env); err != nil {
			return
		}
		// Reply with the received msgID so the follow-up call succeeds only if
		// the already-canceled call never wrote to the wire.
		_, _ = server.Write(encodeFrame([]byte(`[1,` + string(env[1]) + `,null,{"value":"ok"}]`)))
	}()

	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()

	start := time.Now()
	_, err := client.sendCommand(canceledCtx, "Test:Canceled", nil)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	if time.Since(start) > 250*time.Millisecond {
		t.Fatalf("already-canceled sendCommand took too long: %s", time.Since(start))
	}
	if client.conn == nil || client.stickyErr != nil {
		t.Fatalf("already-canceled sendCommand should leave client usable (conn=%v, stickyErr=%v)", client.conn, client.stickyErr)
	}

	raw, err := client.ExecuteScript(context.Background(), "return 'ok';", nil)
	if err != nil {
		t.Fatalf("follow-up command after already-canceled ctx failed: %v", err)
	}
	if string(raw) != `"ok"` {
		t.Fatalf("got %s, want \"ok\"", string(raw))
	}
}

func TestDialMarionetteFailsFastWhenExitedCloses(t *testing.T) {
	port, err := PickFreePort()
	if err != nil {
		t.Fatal(err)
	}
	exited := make(chan struct{})
	close(exited)

	start := time.Now()
	_, err = DialMarionette(context.Background(), "127.0.0.1:"+strconv.Itoa(port), 10*time.Second, exited)
	if err == nil || !strings.Contains(err.Error(), "exited") {
		t.Fatalf("expected fast exit error, got %v", err)
	}
	if time.Since(start) > 250*time.Millisecond {
		t.Fatalf("DialMarionette did not fail fast: %s", time.Since(start))
	}
}

func TestTailWriterTruncationAndConcurrency(t *testing.T) {
	tw := newTailWriter(10)
	_, _ = tw.Write([]byte("123456"))
	_, _ = tw.Write([]byte("7890abcd"))
	if got := tw.String(); got != "567890abcd" {
		t.Fatalf("got %q, want %q", got, "567890abcd")
	}
	_, _ = tw.Write([]byte("0123456789XYZ"))
	if got := tw.String(); got != "3456789XYZ" {
		t.Fatalf("oversized write got %q, want %q", got, "3456789XYZ")
	}

	concurrent := newTailWriter(64)
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			msg := strings.Repeat(strconv.Itoa(id%10), 20) + "\n"
			for j := 0; j < 25; j++ {
				_, _ = concurrent.Write([]byte(msg))
				_ = concurrent.String()
			}
		}(i)
	}
	wg.Wait()
	if len(concurrent.String()) != 64 {
		t.Fatalf("expected bounded len 64, got %d", len(concurrent.String()))
	}

	for _, maxBytes := range []int{0, -5} {
		disabled := newTailWriter(maxBytes)
		n, err := disabled.Write([]byte("discarded"))
		if err != nil || n != len("discarded") {
			t.Fatalf("max=%d Write returned (%d, %v), want (%d, nil)", maxBytes, n, err, len("discarded"))
		}
		if got := disabled.String(); got != "" {
			t.Fatalf("max=%d retained %q, want empty", maxBytes, got)
		}
	}
}

func TestSetScriptTimeout(t *testing.T) {
	client, server := newPipeClient(t)
	var gotMethod string
	var gotParams map[string]any
	errCh := make(chan error, 1)
	go func() {
		r := bufio.NewReader(server)
		raw, err := decodeFrame(r)
		if err != nil {
			errCh <- err
			return
		}
		var env []json.RawMessage
		if err := json.Unmarshal(raw, &env); err != nil {
			errCh <- err
			return
		}
		_ = json.Unmarshal(env[2], &gotMethod)
		_ = json.Unmarshal(env[3], &gotParams)
		_, _ = server.Write(encodeFrame([]byte(`[1,1,null,{}]`)))
		errCh <- nil
	}()

	if err := client.SetScriptTimeout(context.Background(), 0); err == nil {
		t.Fatal("expected error for non-positive script timeout")
	}
	if err := client.SetScriptTimeout(context.Background(), 12345); err != nil {
		t.Fatalf("SetScriptTimeout failed: %v", err)
	}
	if err := <-errCh; err != nil {
		t.Fatalf("server read failed: %v", err)
	}
	if gotMethod != "WebDriver:SetTimeouts" {
		t.Fatalf("got method %q, want WebDriver:SetTimeouts", gotMethod)
	}
	if gotScript, ok := gotParams["script"].(float64); !ok || gotScript != 12345 {
		t.Fatalf("got params %#v, want {\"script\": 12345}", gotParams)
	}
	if client.scriptTimeoutMs != 12345 {
		t.Fatalf("scriptTimeoutMs = %d, want 12345", client.scriptTimeoutMs)
	}
}

func TestWandStateOpacityPredicatesRequireSVGAndNonNil(t *testing.T) {
	zero := 0.0
	half := 0.5
	full := 1.0
	cases := []struct {
		name  string
		state wandState
		idle  bool
		half  bool
		full  bool
		pos   bool
	}{
		{name: "nil opacity", state: wandState{Ready: true, HasSVG: true, Opacity: nil}},
		{name: "missing svg", state: wandState{Ready: true, HasSVG: false, Opacity: &zero}},
		{name: "not ready", state: wandState{Ready: false, HasSVG: true, Opacity: &zero}},
		{name: "valid idle", state: wandState{Ready: true, HasSVG: true, Opacity: &zero}, idle: true},
		{name: "valid half", state: wandState{Ready: true, HasSVG: true, Opacity: &half}, half: true, pos: true},
		{name: "valid full", state: wandState{Ready: true, HasSVG: true, Opacity: &full}, full: true, pos: true},
	}
	for _, tc := range cases {
		if got := tc.state.isIdleOpacity(); got != tc.idle {
			t.Errorf("%s: isIdleOpacity()=%v, want %v", tc.name, got, tc.idle)
		}
		if got := tc.state.isHalfOpacity(); got != tc.half {
			t.Errorf("%s: isHalfOpacity()=%v, want %v", tc.name, got, tc.half)
		}
		if got := tc.state.isFullOpacity(); got != tc.full {
			t.Errorf("%s: isFullOpacity()=%v, want %v", tc.name, got, tc.full)
		}
		if got := tc.state.hasPositiveOpacity(); got != tc.pos {
			t.Errorf("%s: hasPositiveOpacity()=%v, want %v", tc.name, got, tc.pos)
		}
	}

	var decoded wandState
	if err := json.Unmarshal([]byte(`{"ready":true,"hasSVG":false,"opacity":null}`), &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.Opacity != nil || decoded.isIdleOpacity() {
		t.Fatalf("null JSON opacity must decode to nil and fail idle check: %+v", decoded)
	}
}

func TestToolboxHoverPointAvoidsButton(t *testing.T) {
	tb := domRect{X: 0, Y: 0, Width: 220, Height: 800}
	btn := domRect{X: 16, Y: 580, Width: 188, Height: 30}
	x, y := toolboxHoverPoint(tb, btn)
	if !tb.contains(x, y, 0) {
		t.Fatalf("point (%.1f, %.1f) outside toolbox %+v", x, y, tb)
	}
	if btn.contains(x, y, 0) {
		t.Fatalf("point (%.1f, %.1f) unexpectedly inside button %+v", x, y, btn)
	}
}

func TestExpectedSeparatorBackgroundSize(t *testing.T) {
	if got := expectedSeparatorBackgroundSize(true); got != "100% 1px" {
		t.Fatalf("showClearTabs=true: got %q, want %q", got, "100% 1px")
	}
	if got := expectedSeparatorBackgroundSize(false); got != "calc(100% - 4px) 1px" {
		t.Fatalf("showClearTabs=false: got %q, want %q", got, "calc(100% - 4px) 1px")
	}
}

func TestNeutralHoverX(t *testing.T) {
	cases := []struct {
		name        string
		tb          domRect
		windowWidth float64
		wantMin     float64
		wantMax     float64
		avoidTB     bool
	}{
		{
			name:        "left sidebar wide",
			tb:          domRect{X: 0, Y: 0, Width: 220, Height: 800},
			windowWidth: 1280,
			wantMin:     460,
			wantMax:     1260,
			avoidTB:     true,
		},
		{
			name:        "right sidebar wide",
			tb:          domRect{X: 1060, Y: 0, Width: 220, Height: 800},
			windowWidth: 1280,
			wantMin:     20,
			wantMax:     820,
			avoidTB:     true,
		},
		{
			name:        "left sidebar narrow",
			tb:          domRect{X: 0, Y: 0, Width: 220, Height: 800},
			windowWidth: 360,
			wantMin:     20,
			wantMax:     340,
			avoidTB:     true,
		},
		{
			name:        "right sidebar narrow",
			tb:          domRect{X: 140, Y: 0, Width: 220, Height: 800},
			windowWidth: 360,
			wantMin:     20,
			wantMax:     340,
			avoidTB:     true,
		},
		{
			name:        "tiny viewport",
			tb:          domRect{X: 0, Y: 0, Width: 20, Height: 800},
			windowWidth: 30,
			wantMin:     0,
			wantMax:     30,
			avoidTB:     false,
		},
	}
	for _, tc := range cases {
		x := neutralHoverX(tc.tb, tc.windowWidth)
		if x < tc.wantMin || x > tc.wantMax {
			t.Errorf("%s: neutralHoverX()=%.1f outside [%.1f, %.1f]", tc.name, x, tc.wantMin, tc.wantMax)
		}
		if tc.avoidTB && tc.tb.contains(x, tc.tb.Y+tc.tb.Height*0.5, hoverAvoidMarginPx) {
			t.Errorf("%s: neutralHoverX()=%.1f inside toolbox %+v (margin %.1f)", tc.name, x, tc.tb, hoverAvoidMarginPx)
		}
	}
}

func TestResolveOutDirAndZenBinary(t *testing.T) {
	repo := "/example/repo"
	got, err := resolveOutDir("", repo)
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(repo, "tools", "zen-e2e", "out")
	if got != want {
		t.Fatalf("resolveOutDir empty = %q, want %q", got, want)
	}

	t.Setenv("ZEN_BIN", "/custom/zen-env")
	if got := resolveZenBinary(""); got != "/custom/zen-env" {
		t.Fatalf("resolveZenBinary env = %q, want /custom/zen-env", got)
	}
	if got := resolveZenBinary("/flag/zen"); got != "/flag/zen" {
		t.Fatalf("resolveZenBinary explicit = %q, want /flag/zen", got)
	}
}

func TestSanitizeLabel(t *testing.T) {
	cases := map[string]string{
		"":            "unknown",
		"  idle\nok ": "idle ok",
		"100% done":   "100%% done",
		"@file.txt":   `\@file.txt`,
		"@50%\nline":  `\@50%% line`,
	}
	for in, want := range cases {
		if got := sanitizeLabel(in); got != want {
			t.Errorf("sanitizeLabel(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestParseProfilesINIPriorityAndRelative(t *testing.T) {
	tmp := t.TempDir()
	absProfile := filepath.Join(tmp, "abs-profile")
	ini := strings.Join([]string{
		"[InstallABCDEF]",
		"Default=install-rel",
		"",
		"[Profile0]",
		"Name=First",
		"IsRelative=1",
		"Path=prof-rel",
		"",
		"[Profile1]",
		"Name=Abs",
		"IsRelative=0",
		"Path=" + absProfile,
		"",
		"[Profile2]",
		"Name=DupInstall",
		"IsRelative=1",
		"Path=install-rel",
		"",
	}, "\n")
	iniPath := filepath.Join(tmp, "profiles.ini")
	if err := os.WriteFile(iniPath, []byte(ini), 0o600); err != nil {
		t.Fatal(err)
	}

	got, err := parseProfilesINI(iniPath)
	if err != nil {
		t.Fatalf("parseProfilesINI failed: %v", err)
	}
	want := []string{
		filepath.Join(tmp, "install-rel"),
		filepath.Join(tmp, "prof-rel"),
		absProfile,
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("parseProfilesINI mismatch:\ngot:  %v\nwant: %v", got, want)
	}
}

func TestHasSineRuntimeRequiresBothDirs(t *testing.T) {
	tmp := t.TempDir()
	if hasSineRuntime(tmp) {
		t.Fatal("expected empty dir to fail hasSineRuntime")
	}
	if err := os.MkdirAll(filepath.Join(tmp, "chrome", "utils"), 0o700); err != nil {
		t.Fatal(err)
	}
	if hasSineRuntime(tmp) {
		t.Fatal("expected dir with only chrome/utils to fail hasSineRuntime")
	}
	if err := os.MkdirAll(filepath.Join(tmp, "chrome", "JS"), 0o700); err != nil {
		t.Fatal(err)
	}
	if !hasSineRuntime(tmp) {
		t.Fatal("expected dir with chrome/utils and chrome/JS to pass hasSineRuntime")
	}
}

func TestBuildModsJSON(t *testing.T) {
	theme := `{
		"id": "zen-tab-wand",
		"name": "Zen Tab Wand",
		"description": "Test desc",
		"supportsUnload": false,
		"style": {"chrome": "userChrome.css"},
		"scripts": {"auto-organize.uc.mjs": {"include": ["chrome://browser/content/browser.xhtml"]}},
		"preferences": "preferences.json",
		"version": "1.0.7.1",
		"fork": ["zen"],
		"ai": "yes",
		"extraIgnored": "should-not-copy"
	}`
	raw, modID, err := BuildModsJSON([]byte(theme))
	if err != nil {
		t.Fatalf("BuildModsJSON failed: %v", err)
	}
	if modID != "zen-tab-wand" {
		t.Fatalf("got modID %q, want zen-tab-wand", modID)
	}
	var parsed map[string]map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("unmarshal mods.json: %v", err)
	}
	entry := parsed["zen-tab-wand"]
	if entry == nil {
		t.Fatalf("missing zen-tab-wand key in %s", string(raw))
	}
	if entry["enabled"] != true || entry["no-updates"] != true {
		t.Fatalf("expected enabled=true and no-updates=true, got %v", entry)
	}
	if _, exists := entry["extraIgnored"]; exists {
		t.Fatalf("unexpected extraIgnored field in mods.json")
	}
}

func TestBuildUserJSDefaultsAndOverrides(t *testing.T) {
	content, err := BuildUserJS(44556, false, map[string]any{
		"zen.view.show-clear-tabs-button":        false,
		"extensions.zen-auto-organize.ai-engine": "ollama",
		"custom.int":                             42,
		"custom.str":                             `with "quotes"`,
	})
	if err != nil {
		t.Fatalf("BuildUserJS failed: %v", err)
	}
	checks := []string{
		`user_pref("browser.startup.cache", false);`,
		`user_pref("marionette.port", 44556);`,
		`user_pref("sine.allow-unsafe-js", true);`,
		`user_pref("zen.view.show-clear-tabs-button", false);`,
		`user_pref("extensions.zen-auto-organize.ai-engine", "ollama");`,
		`user_pref("custom.int", 42);`,
		`user_pref("custom.str", "with \"quotes\"");`,
	}
	for _, want := range checks {
		if !strings.Contains(content, want) {
			t.Errorf("user.js missing %q\nfull content:\n%s", want, content)
		}
	}
}

func TestProfileCleanupDoesNotTouchSymlinkedRepo(t *testing.T) {
	repoDir := t.TempDir()
	sentinel := filepath.Join(repoDir, "userChrome.css")
	if err := os.WriteFile(sentinel, []byte("/* keep me */"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "theme.json"), []byte(`{"id":"zen-tab-wand","name":"Test"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	sourceDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(sourceDir, "chrome", "utils"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(sourceDir, "chrome", "JS"), 0o700); err != nil {
		t.Fatal(err)
	}

	profile, err := BuildProfile(ProfileConfig{
		RepoRoot:      repoDir,
		SourceProfile: sourceDir,
		Port:          2828,
		Keep:          false,
	})
	if err != nil {
		t.Fatalf("BuildProfile failed: %v", err)
	}
	if err := profile.Cleanup(); err != nil {
		t.Fatalf("Cleanup failed: %v", err)
	}
	if _, err := os.Stat(profile.Dir); !os.IsNotExist(err) {
		t.Fatalf("expected temp profile dir %s to be deleted", profile.Dir)
	}
	data, err := os.ReadFile(sentinel)
	if err != nil {
		t.Fatalf("repo sentinel deleted or unreadable after Cleanup: %v", err)
	}
	if string(data) != "/* keep me */" {
		t.Fatalf("repo sentinel mutated: %q", string(data))
	}
}

func TestPrefFlagAndCLISettings(t *testing.T) {
	cfg, err := parseCLI([]string{
		"--scenario", "wand-fade",
		"--headless=false",
		"--pref", "a.bool=true",
		"--pref", "b.int=7",
		"--pref", `c.quoted="123"`,
		"--pref", "d.raw=ollama",
	})
	if err != nil {
		t.Fatalf("parseCLI failed: %v", err)
	}
	if cfg.headless {
		t.Fatal("expected headless=false")
	}
	if cfg.prefs["a.bool"] != true {
		t.Fatalf("a.bool = %#v", cfg.prefs["a.bool"])
	}
	if cfg.prefs["b.int"] != 7 {
		t.Fatalf("b.int = %#v", cfg.prefs["b.int"])
	}
	if cfg.prefs["c.quoted"] != "123" {
		t.Fatalf("c.quoted = %#v", cfg.prefs["c.quoted"])
	}
	if cfg.prefs["d.raw"] != "ollama" {
		t.Fatalf("d.raw = %#v", cfg.prefs["d.raw"])
	}

	var pf PrefMapFlag
	if err := pf.Set("missingEquals"); err == nil {
		t.Fatal("expected error for --pref without '='")
	}
}

func TestBuildConcatManifestEscapingAndTail(t *testing.T) {
	frames := []FrameMeta{
		{File: "/tmp/it's/frame-0000.png", TMs: 0, Phase: "idle"},
		{File: "/tmp/it's/frame-0001.png", TMs: 120, Phase: "hover"},
		{File: "/tmp/it's/frame-0002.png", TMs: 125, Phase: "hover"},
	}
	manifest, err := BuildConcatManifest(frames)
	if err != nil {
		t.Fatalf("BuildConcatManifest failed: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(manifest), "\n")
	want := []string{
		`ffconcat version 1.0`,
		`file '/tmp/it'\''s/frame-0000.png'`,
		`option framerate 1000`,
		`duration 0.120000`,
		`file '/tmp/it'\''s/frame-0001.png'`,
		`option framerate 1000`,
		`duration 0.016000`,
		`file '/tmp/it'\''s/frame-0002.png'`,
		`option framerate 1000`,
		`duration 0.050000`,
		`file '/tmp/it'\''s/frame-0002.png'`,
		`option framerate 1000`,
	}
	if !reflect.DeepEqual(lines, want) {
		t.Fatalf("manifest mismatch:\ngot:\n%s\nwant:\n%s", strings.Join(lines, "\n"), strings.Join(want, "\n"))
	}
}

func TestAssembleMP4MonotonicPTS(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg not installed")
	}
	if _, err := exec.LookPath("ffprobe"); err != nil {
		t.Skip("ffprobe not installed")
	}

	tmp := t.TempDir()
	colors := []color.RGBA{
		{R: 255, G: 0, B: 0, A: 255},
		{R: 0, G: 255, B: 0, A: 255},
		{R: 0, G: 0, B: 255, A: 255},
		{R: 255, G: 255, B: 0, A: 255},
		{R: 0, G: 255, B: 255, A: 255},
	}
	timestamps := []float64{0, 16, 32, 132, 148}
	frames := make([]FrameMeta, len(timestamps))
	for i, tMs := range timestamps {
		img := image.NewRGBA(image.Rect(0, 0, 16, 16))
		for y := 0; y < 16; y++ {
			for x := 0; x < 16; x++ {
				img.SetRGBA(x, y, colors[i])
			}
		}
		path := filepath.Join(tmp, "f-"+strconv.Itoa(i)+".png")
		f, err := os.Create(path)
		if err != nil {
			t.Fatal(err)
		}
		if err := png.Encode(f, img); err != nil {
			_ = f.Close()
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
		frames[i] = FrameMeta{File: path, TMs: tMs, Phase: "p-" + strconv.Itoa(i)}
	}

	outPath := filepath.Join(tmp, "out.mp4")
	if err := AssembleMP4(context.Background(), frames, outPath); err != nil {
		t.Fatalf("AssembleMP4 failed: %v", err)
	}

	ptsOut, err := exec.Command(
		"ffprobe",
		"-v", "error",
		"-show_entries", "packet=pts_time",
		"-of", "csv=p=0",
		outPath,
	).Output()
	if err != nil {
		t.Fatalf("ffprobe packets failed: %v", err)
	}
	ptsLines := strings.Split(strings.TrimSpace(string(ptsOut)), "\n")
	wantSec := []float64{0.000, 0.016, 0.032, 0.132, 0.148, 0.198}
	if len(ptsLines) != len(wantSec) {
		t.Fatalf("got %d packets (%v), want %d (%v)", len(ptsLines), ptsLines, len(wantSec), wantSec)
	}
	prev := -1.0
	for i, line := range ptsLines {
		pts, err := strconv.ParseFloat(strings.TrimSpace(line), 64)
		if err != nil {
			t.Fatalf("parse pts_time %q: %v", line, err)
		}
		if pts <= prev {
			t.Fatalf("packet PTS not strictly monotonic at index %d: %f after %f (all=%v)", i, pts, prev, ptsLines)
		}
		prev = pts
		if math.Abs(pts-wantSec[i]) > 0.001 {
			t.Fatalf("packet[%d] pts_time=%f, want %f (tol 0.001)", i, pts, wantSec[i])
		}
	}

	durOut, err := exec.Command(
		"ffprobe",
		"-v", "error",
		"-show_entries", "stream=duration",
		"-of", "csv=p=0",
		outPath,
	).Output()
	if err != nil {
		t.Fatalf("ffprobe duration failed: %v", err)
	}
	dur, err := strconv.ParseFloat(strings.TrimSpace(string(durOut)), 64)
	if err != nil {
		t.Fatalf("parse duration %q: %v", string(durOut), err)
	}
	if math.Abs(dur-0.199) > 0.002 {
		t.Fatalf("stream duration=%f, want ~0.199", dur)
	}
}

func TestSampleKeyframesIncludesTransitionsAndNoDuplicates(t *testing.T) {
	var frames []FrameMeta
	phases := []string{"idle", "hover-toolbox", "hover-button", "thinking", "settle"}
	for i := 0; i < 40; i++ {
		frames = append(frames, FrameMeta{
			File:  filepath.Join("/tmp", "f-"+strconv.Itoa(i)+".png"),
			TMs:   float64(i * 50),
			Phase: phases[i/8],
		})
	}
	sampled := SampleKeyframes(frames, 10)
	if len(sampled) != 10 {
		t.Fatalf("unexpected sampled count: %d (want 10)", len(sampled))
	}
	seen := make(map[string]bool)
	prevT := -1.0
	gotPhases := make(map[string]bool)
	for _, f := range sampled {
		if seen[f.File] {
			t.Fatalf("duplicate sampled frame: %s", f.File)
		}
		seen[f.File] = true
		if f.TMs <= prevT {
			t.Fatalf("frames not strictly ordered: %f after %f", f.TMs, prevT)
		}
		prevT = f.TMs
		gotPhases[f.Phase] = true
	}
	for _, p := range phases {
		if !gotPhases[p] {
			t.Fatalf("missing phase transition %q in sampled keyframes", p)
		}
	}
}
