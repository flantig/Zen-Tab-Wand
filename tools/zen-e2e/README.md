# zen-e2e

Zero-dependency Go runner that launches an isolated Zen Browser instance with this repo symlinked as a Sine mod, drives UI states over Marionette, records frames via `drawSnapshot` + `IOUtils.write`, and produces an MP4 video and labeled keyframe contact sheet.

## Requirements

- Go 1.26+ (stdlib only, no external Go modules)
- Zen Browser binary (resolved from `--zen`, `$ZEN_BIN`, `PATH`, or `~/.local/share/zen/zen`)
- An existing Zen profile containing `chrome/utils` and `chrome/JS` (auto-discovered via `~/.config/zen/profiles.ini`)
- `ffmpeg` (H.264 MP4 assembly)
- `magick` (ImageMagick 7 contact sheet generation)

## Usage

Run unit tests:

```bash
cd tools/zen-e2e
go test -race -v ./...
```

Run the `wand-fade` scenario headless (default):

```bash
cd tools/zen-e2e
go run . --scenario wand-fade
```

Run the `progress-styles` scenario headless (records three clips: `progress-shimmer`, `progress-solid`, and `progress-ring`):

```bash
cd tools/zen-e2e
go run . --scenario progress-styles
```

Useful flags:

- `--scenario wand-fade|progress-styles`: Scenario name (default `wand-fade`).
- `--out <dir>`: Output directory for MP4 clips, `*-keyframes.png` sheets, and captured PNG frames (default `<repo>/tools/zen-e2e/out`).
  - `wand-fade` writes `wand-fade.mp4` and `wand-fade-keyframes.png`.
  - `progress-styles` writes `progress-shimmer.{mp4,-keyframes.png}`, `progress-solid.{mp4,-keyframes.png}`, and `progress-ring.{mp4,-keyframes.png}`.
- `--zen <path>`: Path to Zen binary (defaults to `$ZEN_BIN`, `zen` in `PATH`, then `~/.local/share/zen/zen`).
- `--repo <path>`: Path to Zen Tab Wand repo root (auto-detected by walking up for `theme.json` and `userChrome.css`).
- `--source-profile <path>`: Source profile containing `chrome/utils` and `chrome/JS`.
- `--keep-profile`: Preserve the temporary Zen profile directory after exit for inspection.
- `--headless=true|false`: Run Zen headless (default `true`).
- `--dark`: Apply dark theme prefs (`ui.systemUsesDarkTheme`, `layout.css.prefers-color-scheme.content-override`, `extensions.activeThemeID`) before `--pref` overrides.
- `--pref key=value`: Repeatable `user.js` override (supports `bool`, `int`, raw strings, and quoted strings like `"123"`).

## Notes

- The temporary profile symlinks `chrome/utils`, `chrome/JS`, and `zen-tab-wand` from the source profile and repo root. `sine.auto-updates: false` and `no-updates: true` prevent Sine from mutating those symlinked targets during runs, and `os.RemoveAll` unlinks symlinks without traversing into them.
- Zen is started with `MOZ_NO_REMOTE=1`, `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1`, `--new-instance`, `--marionette`, and `--browser` in its own process group (`Setpgid` + `Pdeathsig: SIGKILL`) so it does not collide with an already running Zen session and content children cannot outlive the runner.
- On Zen 1.27b, `SetContext("chrome")` requires the `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1` environment variable, and `--window-size width,height` is only valid with `--screenshot` (outside `--screenshot`, Zen opens it as a URL in Little Zen). Window sizing is done via `window.resizeTo(1280, 800)` after connecting.
- Sine automatically generates `chrome/sine-mods/chrome.css` from `mods.json` on startup, and `WebDriver:PerformActions` natively triggers `zen-has-implicit-hover="true"` in headless mode. Pointer fallback via `windowUtils.sendMouseEvent` is used only when `WebDriver:PerformActions` returns an error; hover attributes are never forced.
- If headless Wayland/compositor behavior ever prevents realistic hover or rendering on a future Zen build, re-run with `--headless=false` inside an isolated compositor session such as `kwin_wayland --virtual` (or `dbus-run-session kwin_wayland --virtual -- ...`).
