package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

const (
	chromeDirName   = "chrome"
	sineModsDirName = "sine-mods"
)

// PrefMapFlag implements flag.Value for repeatable --pref key=value CLI flags.
type PrefMapFlag map[string]any

// String formats stored pref overrides in sorted key order for flag usage output.
func (f *PrefMapFlag) String() string {
	if f == nil || len(*f) == 0 {
		return ""
	}
	keys := slices.Sorted(maps.Keys(*f))
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, fmt.Sprintf("%s=%v", k, (*f)[k]))
	}
	return strings.Join(parts, ",")
}

// Set parses one key=value entry and stores its typed value (bool, int, or string).
func (f *PrefMapFlag) Set(raw string) error {
	key, valStr, ok := strings.Cut(raw, "=")
	if !ok || strings.TrimSpace(key) == "" {
		return fmt.Errorf("invalid --pref %q: expected key=value", raw)
	}
	key = strings.TrimSpace(key)
	if *f == nil {
		*f = make(map[string]any)
	}
	(*f)[key] = parsePrefValue(strings.TrimSpace(valStr))
	return nil
}

// parsePrefValue converts CLI pref strings into bool, int, or string values for user.js.
// Surrounding double quotes force string interpretation even for values like "true" or "123".
func parsePrefValue(raw string) any {
	if len(raw) >= 2 && raw[0] == '"' && raw[len(raw)-1] == '"' {
		var s string
		if err := json.Unmarshal([]byte(raw), &s); err == nil {
			return s
		}
		return raw[1 : len(raw)-1]
	}
	if raw == "true" {
		return true
	}
	if raw == "false" {
		return false
	}
	if n, err := strconv.Atoi(raw); err == nil {
		return n
	}
	return raw
}

// ProfileConfig specifies inputs for constructing an isolated temporary Zen profile.
type ProfileConfig struct {
	RepoRoot      string
	SourceProfile string
	Port          int
	Keep          bool
	Dark          bool
	PrefOverrides map[string]any
}

// Profile represents a built temporary Zen profile directory and its cleanup lifecycle.
type Profile struct {
	Dir       string
	SourceDir string
	RepoRoot  string
	ModID     string
	Port      int
	Keep      bool
}

// BuildProfile creates a temp profile symlinking Sine's runtime and this repo's mod files.
// It writes chrome/sine-mods/mods.json and user.js so Zen boots cleanly with Marionette enabled.
func BuildProfile(cfg ProfileConfig) (*Profile, error) {
	dir, err := os.MkdirTemp("", "zen-e2e-profile-*")
	if err != nil {
		return nil, fmt.Errorf("create temp profile dir: %w", err)
	}
	ok := false
	defer func() {
		if !ok && !cfg.Keep {
			_ = os.RemoveAll(dir)
		}
	}()

	chromeDir := filepath.Join(dir, chromeDirName)
	sineModsDir := filepath.Join(chromeDir, sineModsDirName)
	if err := os.MkdirAll(sineModsDir, 0o700); err != nil {
		return nil, fmt.Errorf("create chrome/sine-mods: %w", err)
	}

	for _, sub := range []string{"utils", "JS"} {
		src := filepath.Join(cfg.SourceProfile, "chrome", sub)
		dst := filepath.Join(chromeDir, sub)
		if err := os.Symlink(src, dst); err != nil {
			return nil, fmt.Errorf("symlink %s -> %s: %w", dst, src, err)
		}
	}

	themeBytes, err := os.ReadFile(filepath.Join(cfg.RepoRoot, "theme.json"))
	if err != nil {
		return nil, fmt.Errorf("read theme.json: %w", err)
	}
	modsJSON, modID, err := BuildModsJSON(themeBytes)
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(filepath.Join(sineModsDir, "mods.json"), modsJSON, 0o600); err != nil {
		return nil, fmt.Errorf("write mods.json: %w", err)
	}
	modLink := filepath.Join(sineModsDir, modID)
	if err := os.Symlink(cfg.RepoRoot, modLink); err != nil {
		return nil, fmt.Errorf("symlink mod dir %s -> %s: %w", modLink, cfg.RepoRoot, err)
	}

	userJS, err := BuildUserJS(cfg.Port, cfg.Dark, cfg.PrefOverrides)
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(filepath.Join(dir, "user.js"), []byte(userJS), 0o600); err != nil {
		return nil, fmt.Errorf("write user.js: %w", err)
	}

	ok = true
	return &Profile{
		Dir:       dir,
		SourceDir: cfg.SourceProfile,
		RepoRoot:  cfg.RepoRoot,
		ModID:     modID,
		Port:      cfg.Port,
		Keep:      cfg.Keep,
	}, nil
}

// Cleanup removes the temporary profile directory unless Keep is true.
// os.RemoveAll unlinks symlinks without traversing into the repo root or source profile.
func (p *Profile) Cleanup() error {
	if p == nil || p.Keep || p.Dir == "" {
		return nil
	}
	return os.RemoveAll(p.Dir)
}

var copiedThemeFields = []string{
	"id",
	"name",
	"description",
	"supportsUnload",
	"style",
	"scripts",
	"preferences",
	"version",
	"fork",
	"ai",
}

// BuildModsJSON converts theme.json into a Sine mods.json object with a single enabled mod entry.
// Returns the formatted JSON bytes and the extracted mod ID.
func BuildModsJSON(themeBytes []byte) ([]byte, string, error) {
	var raw map[string]any
	if err := json.Unmarshal(themeBytes, &raw); err != nil {
		return nil, "", fmt.Errorf("parse theme.json: %w", err)
	}
	modID, _ := raw["id"].(string)
	if modID == "" {
		return nil, "", errors.New("theme.json missing non-empty string field \"id\"")
	}
	entry := make(map[string]any, len(copiedThemeFields)+2)
	for _, field := range copiedThemeFields {
		if v, exists := raw[field]; exists {
			entry[field] = v
		}
	}
	entry["enabled"] = true
	entry["no-updates"] = true

	wrapper := map[string]any{
		modID: entry,
	}
	out, err := json.MarshalIndent(wrapper, "", "  ")
	if err != nil {
		return nil, "", fmt.Errorf("marshal mods.json: %w", err)
	}
	out = append(out, '\n')
	return out, modID, nil
}

// BuildUserJS renders deterministic user.js preferences for isolated Marionette runs.
// When dark is true, dark-theme defaults are applied before overrides so --pref still wins.
func BuildUserJS(port int, dark bool, overrides map[string]any) (string, error) {
	prefs := map[string]any{
		"sine.allow-unsafe-js":                                true,
		"sine.auto-updates":                                   false,
		"sine.engine.auto-update":                             false,
		"sine.mods.disable-all":                               false,
		"marionette.port":                                     port,
		"browser.startup.cache":                               false,
		"toolkit.legacyUserProfileCustomizations.stylesheets": true,
		"zen.welcome-screen.seen":                             true,
		"zen.view.compact.enable-at-startup":                  false,
		"zen.view.show-clear-tabs-button":                     true,
		"extensions.zen-auto-organize.ai-engine":              "off",
		"browser.shell.checkDefaultBrowser":                   false,
		"browser.startup.homepage_override.mstone":            "ignore",
		"browser.sessionstore.resume_from_crash":              false,
		"browser.tabs.warnOnClose":                            false,
		"browser.aboutwelcome.enabled":                        false,
		"datareporting.healthreport.uploadEnabled":            false,
		"datareporting.policy.dataSubmissionEnabled":          false,
		"toolkit.telemetry.enabled":                           false,
		"toolkit.telemetry.unified":                           false,
		"app.update.auto":                                     false,
	}
	if dark {
		prefs["ui.systemUsesDarkTheme"] = 1
		prefs["layout.css.prefers-color-scheme.content-override"] = 0
		prefs["extensions.activeThemeID"] = "firefox-compact-dark@mozilla.org"
	}
	for k, v := range overrides {
		prefs[k] = v
	}

	var b strings.Builder
	b.WriteString("// Generated by zen-e2e. Do not edit.\n")
	for _, k := range slices.Sorted(maps.Keys(prefs)) {
		keyJSON, err := json.Marshal(k)
		if err != nil {
			return "", fmt.Errorf("encode pref key %q: %w", k, err)
		}
		valLit, err := formatUserJSValue(prefs[k])
		if err != nil {
			return "", fmt.Errorf("encode pref %q: %w", k, err)
		}
		fmt.Fprintf(&b, "user_pref(%s, %s);\n", keyJSON, valLit)
	}
	return b.String(), nil
}

// formatUserJSValue encodes a typed Go pref value as a valid JS literal for user_pref().
// Rejects unsupported types so invalid overrides fail loudly before writing user.js.
func formatUserJSValue(v any) (string, error) {
	switch val := v.(type) {
	case bool:
		return strconv.FormatBool(val), nil
	case int:
		return strconv.Itoa(val), nil
	case int64:
		return strconv.FormatInt(val, 10), nil
	case string:
		encoded, err := json.Marshal(val)
		if err != nil {
			return "", err
		}
		return string(encoded), nil
	default:
		return "", fmt.Errorf("unsupported pref value type %T", v)
	}
}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

func dirExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}
