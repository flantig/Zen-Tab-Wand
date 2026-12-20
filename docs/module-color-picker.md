# `modules/color-picker.mjs` — Color picker popover + Zen palette fetch

## Exports

| Name | Notes |
|---|---|
| `fetchZenColorsFromBrowser()` | Reads Zen's live computed tab-group palette from the main browser window and overwrites `HEX_BY_NAME` so swatches in the picker match Zen's actual rendered colors. |
| `swatchBackground(color)` | Resolves a Zen color name or valid hex string to a CSS background value (`""` otherwise). |
| `updateSwatchAppearance(swatch, ruleOrColor, color2OrStyle?, maybeStyle?)` | Accepts either a rule object/stop array + `gradientStyle` (default `"none"`) or legacy `(color, color2, style?)` strings (default `"left-right"`). Paints solid fill when `"none"` or `< 2` stops, gradient via `buildGradientCss` for 2 to 3 stops, or `.zao-swatch-empty` when empty. |
| `openPopoverShell(swatch, opts)` | Shared anchored popover shell supporting optional `className`, `buildTop({ container, close, syncActiveDots, refreshFields })` mounted in `.zao-pop-top` above `.zao-presets`, and `buildFields` returning either a DOM element or `{ el, onRefresh }` for live stop/label refreshes. |
| `openColorPopover(rule, swatch, onChange)` | Opens the popover anchored above `swatch`. `onChange` is called after every preset pick or hex input change so the caller can persist. |
| `openSingleColorPopover(currentHex, swatch, onChange, opts?)` | Opens a strict-hex single-color popover anchored to `swatch` (used by the inline progress color swatch). |

## Why fetch Zen colors at runtime

Zen defines `--tab-group-color-{name}` (the rendering vars) in `tabs.css` which is only loaded for `browser.xhtml`. In `about:preferences` those vars are undefined, so `var(--tab-group-color-blue, #77A1E6)` falls back to our hardcoded hex.

The hardcoded hex is an approximation — it doesn't match what Zen actually paints in the user's current theme. So we reach into the main browser window via `Services.wm.getMostRecentWindow("navigator:browser")`, create a probe `<div>` with `background: light-dark(var(--tab-group-color-{name}), var(--tab-group-color-{name}-invert))` (the same expression Zen uses to render a group label background), and read `getComputedStyle(probe).backgroundColor` to get the actual rendered RGB. That value overwrites `HEX_BY_NAME[name]`.

End result: swatches in the picker match the actual rendered group pill background in the user's theme.

## Popover positioning

The popover is `position: fixed`. We compute `getBoundingClientRect()` on the swatch and place the popover above it (or below if there's not enough room above).

**Critical**: the popover is appended INSIDE Sine's `<dialog class="sineItemPreferenceDialog">` element — not on `document.body`. Reason: the dialog is opened via `showModal()` which puts it in the browser's top layer; anything outside the dialog is hidden underneath. Appending the popover as a child of the dialog inherits the top-layer visibility.

## Outside-click + Escape close

Two document-level listeners attached with `setTimeout(..., 0)` so the click that opens the popover doesn't immediately close it:

- `mousedown` (capture) — closes if the target is outside both the popover and the swatch.
- `keydown` — closes on Escape.

Both call a shared `cleanup()` that removes both listeners.

## Color storage on the rule

| User action | Stored value |
|---|---|
| Click preset dot | `rule.color` is the name string (`"blue"`) |
| Type into first color input | `rule.color` is the hex string (`"#abc123"`) or Zen color name |
| Type into second color input | `rule.color2` is the hex string (`"#def456"`) or Zen color name |
| Third color stop (rules layer) | `rule.color3` is the hex string or Zen color name; `cleanRule` compacts `color3` into `color2` if `color2` is empty |
| Clear an input | matching field is `delete`d |

If only one color is valid (or `gradient-style` is `"none"`), the group renders solid using `rule.color`. When `gradient-style` is not `"none"` and 2 to 3 stops are valid, `groups.mjs` builds the CSS gradient via `buildGradientCss` and adds `.zao-has-gradient` plus `--zao-tab-group-gradient`.
