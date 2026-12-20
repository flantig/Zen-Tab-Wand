# `modules/prefs-ui.mjs` - Settings dialog injection

Watches Sine's preferences page for our mod's settings dialog and coordinates the pinned Group Rules editor, 4-tab settings layout (`modules/prefs-tabs.mjs`), tactile switches (`modules/prefs-switches.mjs`), Proposal B AI Sorting panel (`modules/prefs-ai-panel.mjs`), custom dropdowns, and inline progress color swatch. Also handles stylesheet injection (Sine's chrome CSS pipeline does not reach `about:preferences`).

## Exports

| Name | Notes |
|---|---|
| `setupSettingsObserver()` | Registers the `MutationObserver` watching for our `<dialog>` element, plus an immediate scan of the existing DOM in case our dialog is already mounted. |
| `teardownSettingsObserver()` | Disconnects the observer and tears down the engine-pref observer, rules/skip pref observers, AI panel observer, and tactile switch `MutationObserver` instances (so window unload does not leak observers into the parent process). |
| `installProgressColorControl(dialog)` | Always hides the separate `progress-color` pref row and mounts a compact color swatch inline to the right of the `progress-style` dropdown inside `.zao-progress-style-control`. Idempotent on repeat calls. |
| `updateConditionalFields(dialog)` | Legacy non-tabbed visibility sync. Immediately returns early when `dialog.dataset.zaoTabsMounted === "true"` (Single Visibility Owner invariant: `prefs-ai-panel.mjs` exclusively owns reparented AI rows once tabs are mounted). |

## How we find OUR dialog

Sine creates a `<dialog class="sineItemPreferenceDialog">` inside each mod card. We DON'T match on `[mod-id="zen-tab-wand"]` — that attribute proved unreliable across the rename and across Sine versions. Instead, `isOurDialog(d)` looks for a `.separator-label` element whose text starts with `"Group Rules"` somewhere inside the dialog. That string only appears in our preferences.json, so it's a reliable marker.

The MutationObserver watches `document.body { childList, subtree }`. Sine builds the mods list once when the preferences page is initialized; we usually catch the dialog right then. There's also a fallback that scans for an already-present dialog at observer-setup time, plus a mutation-target check so a separator-label added LATER to an existing dialog (Sine's loadPrefs is async) still triggers the inject path.

When we identify our dialog we also tag it with the `zao-our-dialog` class — a hook for any future scoped CSS overrides.

## Polling for content readiness

Sine's `loadPrefs()` is async — the dialog element is appended to DOM BEFORE its content (separators, inputs, etc.) is populated. We poll for the "Group Rules" separator label (or legacy "Rules") with `INJECT_POLL_INTERVAL_MS` between checks, up to `INJECT_MAX_POLL_ATTEMPTS`. If the separator never appears, we inject the widget at the top of the content area as a fallback.

## What `performInject` does

In order, after migrating `gradient-style` and seeding default rules if unset:

1. **buildRulesEditor + buildSkipDomainsEditor + buildCustomIconsEditor + buildBackupRestoreSection** - builds the custom editors from `modules/widget.mjs` and inserts them after their Sine separators (`Group Rules`, `Skip Domains`, `Look & Feel`, `Backup & Restore`).
2. **tagSeparatorContainers + injectSectionDescriptions + injectSupportButton** (`modules/prefs-tabs.mjs`) - tags separator containers, injects `.zao-pref-description` siblings, and places the `♥ Support` button in `.sineItemPreferenceDialogTopBar` while keeping `Close` autofocused.
3. **installCustomDropdowns + installProgressColorControl** - replaces the three visible native dropdowns (`match-mode`, `gradient-style`, `progress-style`) with shared custom dropdown menus, permanently hides the separate `progress-color` row, and mounts the inline `.zao-progress-color-swatch` next to `progress-style`.
4. **buildAIPanel** (`modules/prefs-ai-panel.mjs`) - builds the Proposal B AI Sorting panel (engine segmented picker, 2x2 intent cards, conditional sub-rows, title-learning toggle, live "When you click the wand" readout, and `<details>` drawer). Hides the 4 native engine/mode dropdown rows inside `.zao-hidden-native-prefs` and reparents the 4 connection/performance rows (`ollama-host`, `ollama-model`, `ollama-warmup`, `local-batch-size`) into the drawer without cloning.
5. **installSettingsTabs** (`modules/prefs-tabs.mjs`) - mounts the 4-tab segmented bar (`Appearance`, `Rule Behavior`, `AI Sorting`, `Data & Skip`) directly beneath the pinned Group Rules editor, reparents existing Sine rows and custom sections into their tab panels, hides moved Sine separators via `.zao-pref-hidden`, and sets `dialog.dataset.zaoTabsMounted = "true"`.
6. **alignSettingRows + installTactileSwitches** (`modules/prefs-switches.mjs`) - aligns setting rows into a 2-column grid and upgrades native HTML/XUL checkboxes into tactile pill switches without breaking Sine bindings.
7. **setupEnginePrefObserver** - watches `ai-engine`, `gradient-style`, `minimal-style`, `progress-style`, and `progress-color`. When `zaoTabsMounted === "true"`, it syncs only the visible appearance/progress dropdowns, progress swatch, rule swatches (`_zaoSyncSwatches`), and one-shot AI engine warnings (`maybeShowEngineWarning`), leaving AI row visibility exclusively to `prefs-ai-panel.mjs`.

## Single Visibility Owner guard (`zaoTabsMounted`)

Once `installSettingsTabs` sets `dialog.dataset.zaoTabsMounted = "true"`, `updateConditionalFields(dialog)` becomes a no-op so it never fights `prefs-ai-panel.mjs` over `.zao-pref-hidden` on the 4 reparented connection/performance rows. `prefs-ai-panel.mjs` owns its own `Services.prefs` observer and `_zaoRefresh({ reopened })` hook.

## Stylesheet injection

`userChrome.css` is loaded into the browser chrome via Sine's `style.chrome` directive — but Sine's stylesheet manager only applies to `chrome://` URLs, not `about:preferences`. So we fetch the CSS file via `chrome://sine/content/zen-tab-wand/userChrome.css` and inject it as an inline `<style>` tag in the preferences document.

Refetched on every dialog open with a `?t=<timestamp>` cache-buster, so iterative CSS edits show up without reloading the prefs tab.

## Dialog re-open refresh

Sine reuses the same `<dialog>` element across open/close cycles. Our injected widget persists in DOM. When the dialog opens, we want the widget to reflect any pref changes that happened while it was closed (e.g. via the tab right-click "Add to Rule…" submenu or an AI Pass 2 rule-grow).

Two refresh paths converge on `refreshDialogPanels(dialog, reason, { reopened })`:
1. **Pref observers** (`widget.mjs`, `prefs-ai-panel.mjs`, `prefs-ui.mjs`) - fire immediately while the dialog is open.
2. **Dialog reopen hooks** (`MutationObserver` on dialog `[open]` attribute and early-return `onOurDialogFound`) - call `_zaoRefresh()`, `_zaoSyncSwatches()`, `syncTactileSwitches()`, `syncProgressColorControl()`, and re-sync the visible custom dropdowns (`match-mode`, `gradient-style`, `progress-style`) from prefs when tabbed.
