# Changelog

## 1.1.0 - 2026-12-22

### Added
- **Redesigned Preview Modal (`Review tab plan`) with per-domain and per-tab exclusion.** Added stretched-button row toggles, `@` domain pills keyed by exact hostname (preserving `news.` subdomains and mapping blank hosts to `local page`), `Show titles` / `Hide titles` per-tab toggling, viewport-clamped `<dialog>`-mounted tooltips with Escape-first dismissal, purple `[T]` title chips with inline warning notes, a contextual Re-assign bar (`Planned groups`, `Existing groups`, `New groups`) with pre-clear title-proposal notices, and dynamic `Apply (...)` counts powered by the pure `modules/preview-plan.mjs` engine.
- **3-stop gradient picker and solid-by-default migration.** Added `color3` rule stop support, a filled-swatch 3-stop gradient popover (`modules/rule-color-popover.mjs`), and a one-shot startup migration defaulting `gradient-style` to `none` while upgrading existing multi-stop rule users to `left-right`.
- **Segmented 4-tab Settings UI, tactile switches, and Proposal B AI panel.** Organized settings into `Appearance`, `Rule Behavior`, `AI Sorting`, and `Data & Skip` tabs while keeping Group Rules pinned above, added accessible tactile switches, and introduced intent cards (`Review & Learn`, `Sort Once`, `Auto-Tidy`, `Custom`) with live wand summary text.
- **Group Rules QoL upgrades.** Added hover/focus drag grips, inline `+@` / `+T` chip add buttons with duplicate pulsing hints, live rule counts, and inline `Remove?` confirmation for non-empty rules.

- **Brainstorm (Ollama).** A slower pass over all eligible tabs: batches with Thinking off, then a final Thinking pass that combines related groups. It ends in a preview where saving sites to Group Rules is opt-in, chip by chip.
- **Ollama batching and batch size.** Large sorts run as sequential batches, with an **Ollama: tabs at a time** setting (default 50).
- **Custom Thinking options.** Off, Per batch, Final pass, or Both.
- **Shared group names.** Brainstorm reuses names across batches above 250 tabs. Custom has a **Group names** choice: Per batch or Shared. **Ollama: group names to reuse** sets how many are passed on (default 60).
- **User manual** under `docs/manual`.
- **Preview chips and rename.** Click a site chip to skip it or save it, and click a new group's name to rename or merge it.

### Changed
- **Breaking up groups with no saved rule is now opt-in**, with separate switches for AI off and AI on, plus **Keep collapsed groups**.
- **Plainer wording** across settings, menus, preview and messages. The menu items are now **Undo last sort** and **Remove group (keep tabs)**.

### Fixed
- **Cancelled or failed Auto-Tidy and Preview Only runs leave the workspace untouched**, and tabs the model gives no answer for stay where they are.
- **Only web (http and https) sites are saved to rules**; model-chosen group names are length and character checked, and tab titles are quoted as data in prompts.
- **Solid-color and prompt-mode rule safety.** Prevented `gradient-style = "none"` from falling back to hidden `color2`/`color3` stops or leaking gradient CSS, and gated both `domainAdditions` paths in `applyPass2` so `prompt` mode never writes unreviewed domain rules.
- **Local AI `identify-only` support and preview stability.** Allowed `identify-only` under Built-in AI (keeping `prompt` Ollama-only), rendered live non-rule workspace groups cleanly in the Preview Modal without counting them as saved domains, and preserved opaque `Canvas`/`CanvasText` modal surfaces for Windows Mica compatibility.

## 1.0.9.1 - 2026-12-20

### Changed
- **Arc-style subject-noun Ollama prompts and snippet signals.** Rewrote the Fresh, Unified, Classify, and Merge prompts to group tabs by concrete 1 to 2 word subject/topic nouns (rather than splitting by media format like "Watching" vs "Reading"), included `titleTerms` examples in rendered category lists, passed local page snippets into batch existing-group classification, and sorted deduplicated prompt tabs canonically for deterministic results.
- **Smarter Ollama merge pass and live workspace target routing.** Added `shouldRunMergePass` to skip unnecessary merge calls on compact multi-tab groups, passed existing rules and live non-rule workspace groups into both unified classification and merge prompts, promoted post-merge matches back into `assignedToExisting` before collision dedupe, and shared `createWorkspaceTabGroup` across Pass 1 and Pass 2.
- **Updated README Ollama model recommendations.** Added `qwen3.5:4b` and `qwen3.5:9b` (Ollama 0.17+) alongside `qwen3:*-instruct-2507-*`, `ministral-3:8b`, and `gemma3:12b`, and documented automatic `think: false` handling for Ollama 0.9+.

### Fixed
- **Non-rule workspace group preservation in AI modes.** Scoped `dissolveStaleGroups` so non-rule workspace groups are no longer dissolved before Pass 2 in non-strict AI, Fresh Rebuild, or Preview Only modes, preventing data loss on modal cancel or Ollama failure and avoiding accidental domain/title-rule writes for manual live-only groups.
- **Missing DOM group creation for saved rule assignments.** Buffered `assignedToExisting` tabs targeting a saved rule with no open DOM group in `applyPass2` and created the rule group with full Look & Feel styling instead of silently dropping those assignments.

## 1.0.9 - 2026-12-19

### Added
- **Tab-sorted monotonic progress bar.** Unified Pass 1 and AI Pass 2 into a single monotonic determinate progress climb (`modules/progress-tracker.mjs`) with a smooth Pass 1 rapid fill, a determinate 0% to 8% metadata prep head, static main/tail bands, tab-count-only tooltips, and a brief 100% completion settle.
- **Fill progress by tabs sorted toggle.** Added a Look & Feel checkbox (on by default) to switch between tab-sorted determinate fill and the classic continuous scrolling/spinning indeterminate animation during AI runs.
- **Ollama NDJSON streaming progress.** Upgraded `ollamaGenerateJson` to stream NDJSON responses with `think: false` and an O(delta) JSON entry scanner (`modules/ollama-stream.mjs`), advancing progress live per completed tab across classify, fresh, merge, and title-learning passes with first-byte, idle, and hard-cap stream timeouts.

### Fixed
- **Local AI tab counts and Preview Modal lifecycle.** Prevented existing-group reference embeddings from inflating displayed tab counts, updated topic model load tooltips, cleared the wand indicator while the Preview Modal is open, and scoped each modal Re-assign action to its own progress tracker.
- **Sidebar progress visibility and unsorted-tab ordering.** Kept the sidebar scrolled to the top with unsorted tabs ordered above Pass 1 groups while AI Pass 2 runs, cancelling scroll guards immediately on manual wheel input.
- **Fresh Rebuild and transient AI group Look & Feel styling.** Applied minimal style (`.zao-minimal` with cleared native `--tab-group-*` colors) and rule appearance syncing consistently across Fresh Rebuild, Preview Only, Group Once, Zen Edit Prompt, and restored groups.

## 1.0.8 - 2026-12-19

### Added
- **Progress indicator styles and inline color picker.** Added a Look & Feel Progress indicator dropdown (`Accent Shimmer fill`, `Solid separator line fill`, and `Stop square with progress ring`) with an inline color swatch for shimmer/solid modes and automatic per-workspace contrast for the ring indicator.
- **Single-flight click-to-cancel and live progress wiring.** Clicking the wand while a run is active cancels it cleanly (after a 400ms double-click guard, with a toast when cancelling a run from another workspace), and metadata, embedding, naming, and Ollama phases now drive live progress updates.
- **Per-workspace transactional Undo.** Added layout-only undo via the tab and wand right-click menus (**Undo last organize**) and `Ctrl+Alt+Z` (`Cmd+Option+Z` on macOS) to restore tab order, groups, collapsed state, and group styling without reverting saved rule changes.
- **Automated JS and Go test suites.** Added `node --test` unit and fake-`gBrowser` integration tests along with a zero-dependency Go Zen E2E animation recorder under `tools/zen-e2e/`.

### Changed
- **Zero-network local page metadata.** Replaced background HTTP snippet fetches with local metadata extraction from loaded tabs and Firefox's Places history cache, never waking unloaded tabs or sending requests to destination sites.
- **Unified AI engine state.** Made `ai-engine` the single source of truth across runtime and settings visibility/behavior rules.

### Fixed
- **Zen 1.27b workspace, group, and split-view safety.** Hardened split-view container handling, Glance tab exclusion, uncolored group color restoration, strict-mode ejection, and `<browser>` focus guards for the undo shortcut.

## 1.0.7.1 - 2026-12-18

### Fixed
- **Pinned-tabs separator and wand fade on Zen 1.26b.** Collapsed and faded the wand slot cleanly while keeping the separator line continuous across themes with `!important` overrides beating Zen author CSS.

## 1.0.7 - 2026-12-07

### Added
- **Follow Group Rules order.** Enabled rule-order sorting (on by default) to arrange rule-matched groups by Group Rules row order and tabs within each group by chip order.
- **Support button.** Added a subtle PayPal support button in the settings dialog header and README.

### Fixed
- **Settings dialog scrolling and split-view guards.** Scrolled the settings dialog into view when opening dropdowns or revealing AI fields, with improved split-view guards and RTL/focus polish.

## 1.0.2 — 2026-06-01

### Added
- **Local AI engine now honours the "When AI creates a new group" dropdown** with all three behaviours: Auto-add, Transient, Fresh categories (previously Ollama-only).
- **Local Fresh mode.** Clusters every tab into new hostname/intent-named groups using the bundled embedding model.
- **Plan Mode (identify-only) modal now works for the Local engine**, not just Ollama.
- **Page-context snippets** (`og:type`, `og:site_name`, first `h1`, description) are now fetched and fed to both engines for better classification.
- **3rd-phase fuzzy name dedupe for Ollama Fresh.** Catches near-duplicate cluster names like "Content Unavailable" + "Content Unavailability" or "Communication Apps" + "Communication Tools".
- **Stickiness in Ollama unified mode.** Tabs already in an existing group can't be pulled into brand-new AI-invented groups — only into other existing groups.
- **Skip Domains** setting (carry-over polish on top of 1.0.1's section).
- **Strict rule enforcement** option that ejects tabs from a group when their hostname isn't listed in that group's rule.
- **Drag-handle reorder** of rules in the settings rules editor.
- **Right-click "Dissolve group"** on tab-groups; **"Add to Rule…" submenu** on tabs.
- **Collapsed-group state persists across browser restarts.**
- **Chunking + hostname-dedupe for Local AI** on workspaces with >75 unmatched tabs. Configurable batch size; soft-cap confirmation modal at >500 tabs.
- **First-time warning modal** when selecting the Ollama or Local AI engine (fires once per engine).
- **README "Choosing an AI model" table** with qwen2.5 size variants.

### Changed
- **Ollama generate timeout raised from 60s → 180s.** Accommodates qwen2.5:7b classifying 100+ unique tabs in one pass.
- **Unified-classifier prompt** now carries an explicit anti-catch-all instruction so the model stops dumping unrelated tabs into a generic existing rule like "Utils".

### Fixed
- **Auto-sort into a collapsed group.** Target group now re-collapses correctly and the newly-added tabs are properly `aria-hidden`.
- **Collapse state survives session restore.** Zen's session save drops the `collapsed` attribute; we re-apply it from a persisted pref on workspace load.
- **In-progress rules with no domains yet** now survive a browser restart and show up in the right-click "Add to Rule…" submenu.

## 1.0.1 — 2026-05-19

### Added
- **Tab right-click "Add to Rule…" submenu.** Hover the new entry on any tab → submenu lists every rule (✓ + disabled for rules that already contain the hostname) plus a **Skip** entry that adds the hostname to the Skip Domains list. Replaces the previous passive auto-add-on-drag behaviour with explicit user intent.
- **Skip Domains** section in settings. Hostnames in this list never get touched by the wand — matching tabs are ejected from any group and parked at the top of the workspace on every click.
- **Strict rule enforcement** toggle under Look & Feel. When on, any tab inside a group whose rule doesn't list its hostname is ejected to the top when you click the wand. Off by default.
- **Backup & Restore Export** now downloads a real JSON file to your default Downloads folder (`wand-backup-<N>groups-<YYYYMMDD-HHmmss>.json`) and registers it in Firefox's downloads panel.
- **Backup file format upgraded** from a bare rules array to `{ rules: [...], skipDomains: [...] }` so the skip-domains list rides along. Import still accepts the legacy bare-array shape.
- Section descriptions under Group Rules / Skip Domains / Backup & Restore / Look & Feel / AI Sorting separators.

### Changed
- **Removed the global TabGrouped auto-add hook.** It listened for any tab joining a group and silently appended the tab's hostname to the matching rule. The hook couldn't reliably distinguish user actions from Zen's async session-restore re-attaches (which fire after we explicitly ungroup a tab), leading to surprise rule bloat. Rule growth now goes through three explicit paths only: the settings rule editor, the right-click submenu, and AI Pass 2.
- **Pass 1 + dedupe no longer grow rules as a side effect.** The wand click is now idempotent on the rules list when AI is off — clicking it never changes your rules.
- Section headers (Group Rules / Skip Domains / Backup & Restore / Look & Feel / AI Sorting) all share Sine's native separator styling for a uniform look.

### Fixed
- **Sticky-drag on Windows.** After the wand sorted tabs, the first drag attempt on any moved tab would silently fail; second attempt worked. Root cause: raw `tabsContainer.insertBefore` left Firefox's `_tPos` cache stale. Now triggers `gZenWorkspaces.updateTabsContainers()` + a cache touch at click end.
- **Plan Mode modal transparency on Windows.** The modal inherited Zen's translucent toolbar background. Switched to opaque `Canvas` system colour.
- **Strict-mode ejection now uses `gBrowser.ungroupTab`** before reparenting, so Zen's group bookkeeping stays in sync and the tab actually stays out of the group.

## 1.0.0 — Initial public release

- Two-pass tab organization: deterministic domain rules first, optional AI fallback (Firefox's bundled smart-tab-embedding model or a local Ollama daemon).
- Pill-table rules editor in settings with per-rule colour picker.
- Plan Mode interactive modal for AI Pass 2 (preview the proposed plan, keep/skip groups, re-assign).
- Backup & Restore export/import (rules only).
- Per-workspace toolbar wand button with wiggle / AI-thinking pulse animations.
- Live re-styling on Minimal Style toggle.
- Optional Ollama warmup preference for low-latency first clicks.
