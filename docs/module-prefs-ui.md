# `modules/prefs-ui.mjs` — Settings dialog injection

Watches Sine's preferences page for our mod's settings dialog and injects the rules editor widget, the Backup & Restore section, section descriptions, and runs the conditional-visibility passes that hide AI fields when the engine pref is off. Also handles the stylesheet (Sine's chrome CSS pipeline doesn't reach `about:preferences`).

## Exports

| Name | Notes |
|---|---|
| `setupSettingsObserver()` | Registers the `MutationObserver` watching for our `<dialog>` element, plus an immediate scan of the existing DOM in case our dialog is already mounted. |
| `teardownSettingsObserver()` | Disconnects the observer + tears down the engine-pref observer + the rules-pref observer (so window unload doesn't leak observers into the parent process). |
| `installProgressColorControl(dialog)` | Always hides the separate `progress-color` pref row and mounts a compact color swatch inline to the right of the `progress-style` dropdown inside `.zao-progress-style-control`. Idempotent on repeat calls. |
| `updateConditionalFields(dialog)` | Recomputes AI row visibility, allowed new-group options, custom dropdown selections, inline progress color swatch visibility/value, and row alignment from `getAIEngine()` without mutating stored prefs. |

## How we find OUR dialog

Sine creates a `<dialog class="sineItemPreferenceDialog">` inside each mod card. We DON'T match on `[mod-id="zen-tab-wand"]` — that attribute proved unreliable across the rename and across Sine versions. Instead, `isOurDialog(d)` looks for a `.separator-label` element whose text starts with `"Group Rules"` somewhere inside the dialog. That string only appears in our preferences.json, so it's a reliable marker.

The MutationObserver watches `document.body { childList, subtree }`. Sine builds the mods list once when the preferences page is initialized; we usually catch the dialog right then. There's also a fallback that scans for an already-present dialog at observer-setup time, plus a mutation-target check so a separator-label added LATER to an existing dialog (Sine's loadPrefs is async) still triggers the inject path.

When we identify our dialog we also tag it with the `zao-our-dialog` class — a hook for any future scoped CSS overrides.

## Polling for content readiness

Sine's `loadPrefs()` is async — the dialog element is appended to DOM BEFORE its content (separators, inputs, etc.) is populated. We poll for the "Group Rules" separator label (or legacy "Rules") with `INJECT_POLL_INTERVAL_MS` between checks, up to `INJECT_MAX_POLL_ATTEMPTS`. If the separator never appears, we inject the widget at the top of the content area as a fallback.

## What `performInject` does

In order, after the rules editor is appended:

1. **buildRulesEditor + buildSkipDomainsEditor + buildBackupRestoreSection** — three custom blocks inserted as siblings of their respective Sine separators (Group Rules / Skip Domains / Backup & Restore) declared in `preferences.json`. `findSeparatorContainer(dialog, "Group Rules")` locates the separator container, then `insertAfter()` drops our content as its next sibling. All three sections inherit Sine's native separator styling.
2. **tagSeparatorContainers** — adds `.zao-section-header-row` to the parent `<vbox>` of each `.separator-label`. Tagging is consistent across our injected header and Sine's native ones, even though we don't currently style on it.
3. **injectSectionDescriptions** — adds a `.zao-pref-description` paragraph as a sibling of each separator container, sourced from a constant list in this module. Idempotent (skips if a description already follows).
4. **injectSupportButton** — adds a `♥ Support` `<button>` in `.sineItemPreferenceDialogTopBar` right after the `<h3>` title (keeping `Close` autofocused on the right edge) that opens `CONFIG.DONATE_URL` in a new tab.
5. **alignSettingRows** — tags native Look & Feel and AI preference rows so labels and controls share fixed columns. Checkbox controls stay first in DOM order for Sine's toggle code, then CSS grid places them in the shared control column.
6. **installCustomDropdowns** — hides Sine's native dropdown controls and installs one shared dropdown UI for every dropdown pref. Closed buttons show the short label before the dash separator; opened menus show the full explanatory option labels and smoothly scroll the dialog into view (flipping upward only if downward scrolling cannot fit the menu).
7. **installProgressColorControl** - hides the separate `progress-color` pref row permanently and wraps the `progress-style` custom dropdown together with a compact `.zao-progress-color-swatch` button inside `.zao-progress-style-control`. Clicking the swatch opens `openSingleColorPopover` (with preset dots and a hex input).
8. **setupEnginePrefObserver** - installs an `nsIPrefBranch.addObserver` on `extensions.zen-auto-organize.ai-engine`, `progress-style`, and `progress-color`. On change, re-runs `updateConditionalFields` using prefs as the single source of truth (AI warning modals stay gated on `ai-engine`).
9. **updateConditionalFields** - delegates visibility rules and new-group behavior coercion to `modules/ai-engine-fields.mjs`, toggles `.zao-pref-hidden` on each AI-related row, keeps the separate `progress-color` row hidden while toggling `.zao-pref-hidden` on the inline progress swatch (visible for `shimmer` and `solid`, hidden for `ring`), and scrolls newly revealed AI fields into view when interactively selecting `local` or `ollama`. Engine `"off"` hides all conditional AI rows; `"local"` shows new-group behavior plus `localBatchSize` and limits new-group choices to the four Local-supported modes (`"auto-add"`, `"transient"`, `"fresh-categories"`, and `"identify-only"`); `"ollama"` shows title learning, existing/new behavior, and Ollama host/model/warmup (while keeping `localBatchSize` hidden). New-group coercion is non-destructive: stored `"prompt"` stays preserved in prefs across `ollama -> local -> ollama` and is displayed as `"auto-add"` under Local.

## Stylesheet injection

`userChrome.css` is loaded into the browser chrome via Sine's `style.chrome` directive — but Sine's stylesheet manager only applies to `chrome://` URLs, not `about:preferences`. So we fetch the CSS file via `chrome://sine/content/zen-tab-wand/userChrome.css` and inject it as an inline `<style>` tag in the preferences document.

Refetched on every dialog open with a `?t=<timestamp>` cache-buster, so iterative CSS edits show up without reloading the prefs tab.

## Dialog re-open refresh

Sine reuses the same `<dialog>` element across open/close cycles. Our injected widget persists in DOM. When the dialog opens, we want the widget to reflect any pref changes that happened while it was closed (e.g. via the tab right-click "Add to Rule…" submenu or an AI Pass 2 rule-grow).

Two refresh paths converge here:
1. **Pref observer in widget.mjs** — fires immediately if the rules pref changes while the dialog is open.
2. **MutationObserver on dialog `[open]` attribute** — fires when `showModal()` is called, refreshing the widget from the pref AND re-running `updateConditionalFields` (in case Sine re-rendered the AI rows on reopen).

Both call the widget's `_zaoRefresh()` hook (set on the widget container by `widget.mjs`).
