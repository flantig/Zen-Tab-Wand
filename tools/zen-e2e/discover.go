package main

import (
	"bufio"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
)

// PickFreePort asks the kernel for an unused localhost TCP port.
// There is a small TOCTOU window between closing the listener and Zen binding marionette.port.
func PickFreePort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, fmt.Errorf("pick free port: %w", err)
	}
	addr, ok := ln.Addr().(*net.TCPAddr)
	_ = ln.Close()
	if !ok {
		return 0, errors.New("pick free port: unexpected listener address type")
	}
	return addr.Port, nil
}

// DiscoverRepoRoot finds the directory containing both theme.json and userChrome.css.
// Starts at explicit if provided, otherwise walks upward from the current working directory.
func DiscoverRepoRoot(explicit string) (string, error) {
	if explicit != "" {
		abs, err := filepath.Abs(explicit)
		if err != nil {
			return "", err
		}
		if hasRepoMarkers(abs) {
			return abs, nil
		}
		return "", fmt.Errorf("repo root %s missing theme.json or userChrome.css", abs)
	}

	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		if hasRepoMarkers(dir) {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", errors.New("could not find repo root with theme.json and userChrome.css")
		}
		dir = parent
	}
}

// hasRepoMarkers reports whether dir contains both theme.json and userChrome.css.
func hasRepoMarkers(dir string) bool {
	return fileExists(filepath.Join(dir, "theme.json")) &&
		fileExists(filepath.Join(dir, "userChrome.css"))
}

// DiscoverSourceProfile locates a Zen profile containing both chrome/utils and chrome/JS.
// When explicit is empty, it checks ~/.config/zen/profiles.ini ([Install*] before [Profile*])
// and then scans direct subdirectories of ~/.config/zen.
func DiscoverSourceProfile(explicit string) (string, error) {
	if explicit != "" {
		abs, err := filepath.Abs(explicit)
		if err != nil {
			return "", err
		}
		if hasSineRuntime(abs) {
			return abs, nil
		}
		return "", fmt.Errorf("source profile %s missing chrome/utils or chrome/JS", abs)
	}

	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	zenConfigDir := filepath.Join(home, ".config", "zen")
	iniPath := filepath.Join(zenConfigDir, "profiles.ini")
	if fileExists(iniPath) {
		if candidates, err := parseProfilesINI(iniPath); err == nil {
			for _, cand := range candidates {
				if hasSineRuntime(cand) {
					return cand, nil
				}
			}
		}
	}

	entries, err := os.ReadDir(zenConfigDir)
	if err != nil {
		return "", fmt.Errorf("scan zen config dir %s: %w", zenConfigDir, err)
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		cand := filepath.Join(zenConfigDir, entry.Name())
		if hasSineRuntime(cand) {
			return cand, nil
		}
	}
	return "", fmt.Errorf("no Zen profile with chrome/utils and chrome/JS found under %s", zenConfigDir)
}

// hasSineRuntime reports whether profileDir contains both chrome/utils and chrome/JS directories.
func hasSineRuntime(profileDir string) bool {
	return dirExists(filepath.Join(profileDir, "chrome", "utils")) &&
		dirExists(filepath.Join(profileDir, "chrome", "JS"))
}

// parseProfilesINI returns candidate profile paths ordered with [Install*] Default= entries first,
// followed by [Profile*] Path= entries honoring IsRelative=1 vs IsRelative=0.
func parseProfilesINI(iniPath string) ([]string, error) {
	f, err := os.Open(iniPath)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()

	baseDir := filepath.Dir(iniPath)
	var section string
	var installDefaults []string
	type profileEntry struct {
		path       string
		isRelative bool
	}
	var profiles []profileEntry
	current := profileEntry{isRelative: true}

	flushProfile := func() {
		if strings.HasPrefix(section, "Profile") && current.path != "" {
			profiles = append(profiles, current)
		}
		current = profileEntry{isRelative: true}
	}

	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, ";") || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			flushProfile()
			section = strings.TrimSpace(line[1 : len(line)-1])
			continue
		}
		key, val, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		key = strings.TrimSpace(key)
		val = strings.TrimSpace(val)

		if strings.HasPrefix(section, "Install") && key == "Default" && val != "" {
			if filepath.IsAbs(val) {
				installDefaults = append(installDefaults, val)
			} else {
				installDefaults = append(installDefaults, filepath.Join(baseDir, val))
			}
			continue
		}
		if strings.HasPrefix(section, "Profile") {
			switch key {
			case "Path":
				current.path = val
			case "IsRelative":
				current.isRelative = (val != "0")
			}
		}
	}
	flushProfile()
	if err := scanner.Err(); err != nil {
		return nil, err
	}

	var out []string
	seen := make(map[string]bool)
	add := func(p string) {
		p = filepath.Clean(p)
		if !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	for _, p := range installDefaults {
		add(p)
	}
	for _, entry := range profiles {
		if entry.isRelative {
			add(filepath.Join(baseDir, entry.path))
		} else {
			add(entry.path)
		}
	}
	return out, nil
}
