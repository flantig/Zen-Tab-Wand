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

Run `settings-v11` and `preview-modal` to check the Ollama cards at desktop and compact widths and the Brainstorm preview's keyboard-operated rule chips. These scenarios use the isolated Zen profile and do not run a model.

### `sort-batching` (manual, heavyweight, opt-in only)

Drives a real wand sort of 120 tabs through the Ollama batching path and writes before/after screenshots plus an annotated composite. Run it only when working on batching, sorting, or the Ollama request path. It is never part of `go test`, the default scenario, or any hook, gate, or CI step; it runs only with an explicit `--scenario sort-batching`.

It uses your **real local Ollama** (`http://localhost:11434`, model `ministral-3:8b`) and checks `GET /api/tags` first, failing clearly if the daemon or model is missing. Requests are strictly sequential (the extension's batching), and the run can take several minutes. Zen talks to a recording reverse proxy on a free 127.0.0.1 port that forwards to Ollama unchanged (streams included) and logs each prompt's tabs and the model's answer. The Ollama warmup pref is turned off for the run so the model is not pinned in memory.

```bash
cd tools/zen-e2e
go run . --scenario sort-batching --out ../../screenshots/sort-batching
```

Cheap debugging run (12 tabs, batch size 5, three requests; the pref value must be a quoted string):

```bash
go run . --scenario sort-batching --sort-tabs 12 \
  --pref 'extensions.zen-auto-organize.ai-ollama-batch-size="5"' --out ../../screenshots/sort-batching-debug
```

How it works: the isolated profile gets Ollama as engine, intent Sort once (transient new-group and existing behavior, so no preview modal), title learning off, an unset batch size (default 50), and a Local AI acknowledgement left unset so no embedding model can load. A local page server serves ~120 distinct-title pages on `*.localhost` hosts (not in the skip list). Tabs are opened so the tab strip holds eight topic families (Python, Rust, Cooking, Travel, GPU, Yu-Gi-Oh, News, Gardening) spread over the three batches (50, 50, 20). The extension cuts batches from the tab strip order, so look-alike tabs land in different batches. The sort is triggered by clicking the real wand button. A mid-run frame is taken while the proxy parks the second request.

Outputs in `--out`:

- `sort-batching-before.png`, `sort-batching-progress.png`, `sort-batching-after.png`: the sidebar (widened to 420px) before, mid-run, and after.
- `batches.json`: per batch the request number, tabs with the model's answer and its group after the per-batch merge pass, group counts and merge requests, plus the computed analysis (group names that spanned batches, and where each seed family ended up).
- `sort-batching-annotated.png`: before | after | batch panel. The panel lists each batch's groups and tab titles (colored by seed family), marks groups that coalesced across batches (green), and lists seed families that ended up in two or more differently named groups (orange box), which is the honest limit of batching.

Assertions are structural only (nothing depends on group names): classification requests equal `ceil(N/batch size)`, each prompt is its planned slice of the tab strip, at most one request in flight, clean 200 replies, merge requests bounded to their own batch, every tab present exactly once, ungrouped tabs are only tabs the model skipped, live group names are unique, and every name proposed by several batches ends as exactly one live group.

Useful flags:

- `--scenario wand-fade|progress-styles|settings-v11|preview-modal|sort-batching`: Scenario name (default `wand-fade`). `sort-batching` is manual and heavyweight, see above.
- `--sort-tabs <n>`: `sort-batching` only. Open `n` fixture tabs instead of all 120 (for cheap debugging with a small batch size `--pref`).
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

## Brainstorm recall experiment

From the repository root, run the opt-in comparison against the local Ollama daemon:

```bash
node tools/zen-e2e/brainstorm-bench.mjs \
  --fixture screenshots/brainstorm-evaluation/regular-deepseek/result.json \
  --out screenshots/brainstorm-overnight
```

The input is a JSON object with a `fixture` array of 120 synthetic tabs. Each tab has a distinct `Host` ending in `.localhost`, a `Title`, a scoring-only `Family`, and an optional `Description`. The experiment needs the installed `qwen3.5:4b` and `deepseek-r1:7b` models. It does not launch Zen.

Each configuration makes three fast classification requests and then uses Thinking in the bounded reconciliation stage. Qwen compares a representative title, distinctive keywords, and keywords with broader grouping guidance. DeepSeek repeats the last configuration. Keyword selection uses term support within each proposal and downweights words that appear across many proposals. The final pass sees up to six terms in at most 84 bytes per proposal. These trials vary tab order and batch composition on a single fixture.

By default the runner attempts ten permutations per configuration, with a 150-second request limit and a 480-second trial limit. For a short run, use `--trials 1` and a separate output directory. A timeout or malformed answer counts as a failed attempt, and the runner continues with the next trial.

Each trial JSON records request timing, grouping assignments, and scores before and after reconciliation when available. `summary.json` reports completion and failure counts, score distributions, paired changes in recall, and the Qwen cohort that completed all three prompts with identical pre-reconciliation classifications. The runner saves the summary after each completed trial. Restarting the same command resumes the directory and skips completed trials. The manifest binds results to the fixture, model digests, implementation, seeds, and limits. If a forced process kill leaves a `.running` lock, check the recorded PID has exited before removing that lock.

## Notes

- The temporary profile symlinks `chrome/utils`, `chrome/JS`, and `zen-tab-wand` from the source profile and repo root. `sine.auto-updates: false` and `no-updates: true` prevent Sine from mutating those symlinked targets during runs, and `os.RemoveAll` unlinks symlinks without traversing into them.
- Zen is started with `MOZ_NO_REMOTE=1`, `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1`, `--new-instance`, `--marionette`, and `--browser` in its own process group (`Setpgid` + `Pdeathsig: SIGKILL`) so it does not collide with an already running Zen session and content children cannot outlive the runner.
- On Zen 1.27b, `SetContext("chrome")` requires the `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1` environment variable, and `--window-size width,height` is only valid with `--screenshot` (outside `--screenshot`, Zen opens it as a URL in Little Zen). Window sizing is done via `window.resizeTo(1280, 800)` after connecting.
- Sine automatically generates `chrome/sine-mods/chrome.css` from `mods.json` on startup, and `WebDriver:PerformActions` natively triggers `zen-has-implicit-hover="true"` in headless mode. Pointer fallback via `windowUtils.sendMouseEvent` is used only when `WebDriver:PerformActions` returns an error; hover attributes are never forced.
- If headless Wayland/compositor behavior ever prevents realistic hover or rendering on a future Zen build, re-run with `--headless=false` inside an isolated compositor session such as `kwin_wayland --virtual` (or `dbus-run-session kwin_wayland --virtual -- ...`).
