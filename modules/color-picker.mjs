// Zen Tab Wand — color picker UI used inside the settings widget rows.
// Includes the swatch, the popover with 9 Zen presets + a hex input, and a runtime
// fetch of Zen's actual rendered palette so swatches match the live theme.

import {
  ARIA_INVALID_ATTR,
  ARIA_LABEL_ATTR,
  CONFIG,
  DEFAULT_PROGRESS_COLOR,
  DIALOG_SELECTOR,
  FALLBACK_GRADIENT_STYLE,
  LOG,
  PRESET_COLORS,
  HEX_BY_NAME,
  h,
  bgForName,
  buildGradientCss,
  getRuleStops,
  isZenColorName,
  isValidHex,
} from "./config.mjs";

const MOUSEDOWN_EVENT = "mousedown";
const activePopoverCleanups = new Map();
let hexHintSeq = 0;

// Zen's --tab-group-color-* CSS vars are defined in tabs.css which only loads in
// browser.xhtml, not in about:preferences. Reach into the main browser window and
// ask it to compute each color (using the same light-dark expression Zen uses to
// render a group label background), then update HEX_BY_NAME so picker swatches match
// the live theme.
export const fetchZenColorsFromBrowser = () => {
  try {
    const browserWin = Services.wm.getMostRecentWindow("navigator:browser");
    if (!browserWin?.document?.documentElement) return;
    const browserDoc = browserWin.document;
    for (const { name } of PRESET_COLORS) {
      const probe = browserDoc.createElement("div");
      probe.style.cssText = `background: light-dark(var(--tab-group-color-${name}), var(--tab-group-color-${name}-invert)); display: none;`;
      browserDoc.documentElement.appendChild(probe);
      const computed = browserWin.getComputedStyle(probe).backgroundColor;
      probe.remove();
      // Filter the sentinel values getComputedStyle returns when a var() reference
      // doesn't resolve: pure black / fully transparent. (Zen's palette never
      // includes either, so this is a safe heuristic for "var was undefined".)
      if (computed && computed !== "rgb(0, 0, 0)" && computed !== "rgba(0, 0, 0, 0)") {
        HEX_BY_NAME.set(name, computed);
      }
    }
    console.log(`${LOG} fetched Zen tab-group palette (theme-rendered) from browser window`);
  } catch (e) {
    console.warn(`${LOG} fetchZenColorsFromBrowser failed:`, e);
  }
};

/**
 * Resolve a Zen preset name or hex string to a CSS background value.
 * Returns "" for empty or unrecognized inputs.
 */
export const swatchBackground = (color) => {
  if (color && isZenColorName(color)) {
    return bgForName(color);
  }
  if (color && isValidHex(color)) return color;
  return "";
};

/**
 * Paint a swatch element from either a rule object/stop array and gradient style
 * or legacy `(color, color2, style)` string arguments. Falls back to solid fill
 * when `gradientStyle` is "none" or fewer than two resolved stops exist.
 */
export const updateSwatchAppearance = (
  swatch,
  ruleOrColor,
  color2OrStyle = "",
  maybeStyle = undefined,
) => {
  let rawStops;
  let gradientStyle;
  if (ruleOrColor && typeof ruleOrColor === "object") {
    rawStops = Array.isArray(ruleOrColor)
      ? ruleOrColor.filter((v) => typeof v === "string" && v.trim() !== "")
      : getRuleStops(ruleOrColor);
    gradientStyle = color2OrStyle || "none";
  } else {
    rawStops = [ruleOrColor, color2OrStyle].filter(
      (v) => typeof v === "string" && v.trim() !== "",
    );
    gradientStyle = maybeStyle ?? FALLBACK_GRADIENT_STYLE;
  }

  const resolved = rawStops
    .map((raw) => ({ raw, bg: swatchBackground(raw) }))
    .filter((stop) => stop.bg);
  if (resolved.length === 0) {
    swatch.style.background = "";
    swatch.classList.add("zao-swatch-empty");
    swatch.title = "Click to pick a color";
    return;
  }

  swatch.classList.remove("zao-swatch-empty");
  const gradientCss = buildGradientCss(
    resolved.map((stop) => stop.bg),
    gradientStyle,
  );
  if (gradientCss) {
    swatch.style.background = gradientCss;
    swatch.title = `Gradient: ${resolved.map((stop) => stop.raw).join(" to ")}`;
    return;
  }

  swatch.style.background = resolved[0].bg;
  swatch.title = `Color: ${resolved[0].raw}`;
};

/**
 * Mount `pop` anchored to `anchor` inside the nearest `.sineItemPreferenceDialog`
 * (for modal top-layer stacking) or `document.body`. Cleans up any prior popover
 * registered for `replaceSelector`, clamps fixed coordinates to the viewport,
 * registers deferred capture-phase outside-click and Escape dismissal, and returns
 * `{ close }`.
 */
export const mountAnchoredPopover = (
  pop,
  anchor,
  { onDismiss, focusEl, selectFocus = false, focusAsync = false, replaceSelector } = {},
) => {
  if (replaceSelector) {
    activePopoverCleanups.get(replaceSelector)?.();
    document.querySelectorAll(replaceSelector).forEach((p) => p.remove());
  }

  let closed = false;
  const closeIfOutside = (e) => {
    if (!pop.contains(e.target) && !anchor?.contains?.(e.target) && e.target !== anchor) close();
  };
  const onKey = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      close({ restoreFocus: true });
    }
  };
  const cleanup = () => {
    if (closed) return;
    closed = true;
    pop.remove();
    document.removeEventListener(MOUSEDOWN_EVENT, closeIfOutside, true);
    document.removeEventListener("keydown", onKey, true);
    if (replaceSelector && activePopoverCleanups.get(replaceSelector) === cleanup) {
      activePopoverCleanups.delete(replaceSelector);
    }
    onDismiss?.();
  };
  const close = ({ restoreFocus = false } = {}) => {
    if (closed) return;
    cleanup();
    if (restoreFocus) anchor?.focus?.();
  };
  if (replaceSelector) {
    activePopoverCleanups.set(replaceSelector, cleanup);
  }

  // Append INSIDE the dialog (not document.body) so the popover shares the
  // top-layer that .showModal() creates. Anything outside the dialog gets hidden
  // by the modal backdrop.
  const dialog = anchor.closest?.(DIALOG_SELECTOR) || document.body;
  dialog.appendChild(pop);

  // Position above the anchor (fixed coords, relative to viewport), clamped so
  // the popover never clips off the right or bottom edge on narrow viewports.
  const r = anchor.getBoundingClientRect();
  const popRect = pop.getBoundingClientRect();
  const gap = CONFIG.POPOVER_GAP_PX;
  const viewW = document.documentElement?.clientWidth || window.innerWidth || 0;
  const maxLeft = viewW > 0 ? Math.max(gap, viewW - popRect.width - gap) : r.left;
  pop.style.left = `${Math.min(Math.max(gap, r.left), maxLeft)}px`;
  const aboveTop = r.top - popRect.height - gap;
  pop.style.top = `${aboveTop >= gap ? aboveTop : r.bottom + gap}px`;

  const applyFocus = () => {
    focusEl?.focus?.({ preventScroll: true });
    if (selectFocus) focusEl?.select?.();
  };
  if (focusEl && !focusAsync) applyFocus();

  setTimeout(() => {
    if (closed) return;
    document.addEventListener(MOUSEDOWN_EVENT, closeIfOutside, true);
    document.addEventListener("keydown", onKey, true);
    if (focusEl && focusAsync) applyFocus();
  }, 0);

  return { close };
};

/**
 * Open a shared color popover shell anchored to `swatch`.
 * Mounts an optional `.zao-pop-top` region above keyboard-accessible preset dots
 * and supports either a plain DOM node or `{ el, onRefresh }` from `buildFields`
 * so multi-stop callers can refresh hex inputs and action labels in place.
 */
export const openPopoverShell = (
  swatch,
  {
    className = "",
    getPresetValue,
    getPresetBackground,
    isPresetActive,
    onSelectPreset,
    buildTop,
    buildFields,
  },
) => {
  const pop = h("div");
  pop.className = className ? `zao-color-popover ${className}` : "zao-color-popover";

  const presets = h("div");
  presets.className = "zao-presets";

  let closePopover = () => {};
  let refreshFieldsFn = null;
  const close = (opts) => closePopover(opts);
  const refreshFields = () => refreshFieldsFn?.();

  const syncActiveDots = (selectedValue) => {
    presets.querySelectorAll(".zao-preset").forEach((p) => {
      const active = isPresetActive(p.dataset.zaoColor, selectedValue);
      p.classList.toggle("zao-preset-active", active);
      p.setAttribute("aria-pressed", active ? "true" : "false");
    });
  };

  if (buildTop) {
    const top = h("div");
    top.className = "zao-pop-top";
    pop.appendChild(top);
    buildTop({ container: top, close, syncActiveDots, refreshFields });
  }

  for (const preset of PRESET_COLORS) {
    const value = getPresetValue(preset);
    const dot = h("div");
    dot.className = "zao-preset";
    dot.setAttribute("role", "button");
    dot.setAttribute("tabindex", "0");
    dot.setAttribute(ARIA_LABEL_ATTR, `${preset.name} (${preset.hex})`);
    dot.dataset.zaoColor = value;
    dot.style.background = getPresetBackground(preset);
    const active = isPresetActive(value);
    dot.setAttribute("aria-pressed", active ? "true" : "false");
    if (active) dot.classList.add("zao-preset-active");
    dot.title = preset.name;

    const activate = (e) => {
      e.preventDefault();
      e.stopPropagation();
      onSelectPreset(preset, value);
      syncActiveDots(value);
    };
    dot.addEventListener("click", activate);
    dot.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") activate(e);
    });
    presets.appendChild(dot);
  }
  pop.appendChild(presets);

  const fieldsResult = buildFields({ close, syncActiveDots });
  if (fieldsResult) {
    const isDescriptor = typeof fieldsResult === "object" && "el" in fieldsResult;
    const fieldsEl = isDescriptor ? fieldsResult.el : fieldsResult;
    if (fieldsEl) pop.appendChild(fieldsEl);
    if (isDescriptor && fieldsResult.onRefresh) {
      refreshFieldsFn = fieldsResult.onRefresh;
    }
  }

  const focusTarget =
    pop.querySelector?.("input") ||
    presets.querySelector?.(".zao-preset-active") ||
    presets.querySelector?.(".zao-preset");
  ({ close: closePopover } = mountAnchoredPopover(pop, swatch, {
    replaceSelector: ".zao-color-popover",
    focusEl: focusTarget,
  }));

  return { pop, presets, close, syncActiveDots, refreshFields };
};

// Open the color popover anchored above the given swatch element.
// `onChange` is called whenever the rule's color is mutated (so the caller can persist).
export const openColorPopover = (rule, swatch, onChange) => {
  let hexInput; // declared up here so preset clicks can mirror the primary color

  openPopoverShell(swatch, {
    getPresetValue: (preset) => preset.name,
    getPresetBackground: (preset) => bgForName(preset.name),
    isPresetActive: (dotValue, selected = rule.color) => dotValue === selected,
    onSelectPreset: (_preset, name) => {
      rule.color = name;
      onChange();
      updateSwatchAppearance(swatch, name, rule.color2);
      if (hexInput) hexInput.value = name;
    },
    buildFields: ({ close }) => {
      const fields = h("div", { class: "zao-color-fields" });
      const makeHexInput = (key, placeholder) => {
        const input = h("input");
        input.type = "text";
        input.className = "zao-color-hex";
        input.placeholder = placeholder;
        input.value = rule[key] || "";
        input.spellcheck = false;
        input.addEventListener("input", () => {
          const v = input.value.trim();
          if (v === "") {
            delete rule[key];
            onChange();
            updateSwatchAppearance(swatch, rule.color, rule.color2);
          } else if (isValidHex(v) || isZenColorName(v)) {
            rule[key] = v;
            onChange();
            updateSwatchAppearance(swatch, rule.color, rule.color2);
          }
        });
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            close({ restoreFocus: true });
          }
        });
        input.addEventListener("click", (e) => e.stopPropagation());
        return input;
      };
      hexInput = makeHexInput("color", "#start or name");
      fields.appendChild(hexInput);
      fields.appendChild(makeHexInput("color2", "#end or name"));
      return fields;
    },
  });
};

/**
 * Open a strict-hex single-color popover anchored to `swatch`.
 * Preset dots always read `preset.hex` directly (never `HEX_BY_NAME`, which
 * `fetchZenColorsFromBrowser()` overwrites with `rgb(...)` strings) and typed
 * values are validated strictly via `isValidHex`.
 */
export const openSingleColorPopover = (currentHex, swatch, onChange, opts = {}) => {
  let activeHex = isValidHex(currentHex) ? currentHex : "";
  let hexInput;
  const placeholder = opts.placeholder ?? DEFAULT_PROGRESS_COLOR;
  const ariaLabel = opts.ariaLabel ?? "Hex color value";

  const sameHex = (a, b) =>
    typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

  openPopoverShell(swatch, {
    getPresetValue: (preset) => preset.hex,
    getPresetBackground: (preset) => preset.hex,
    isPresetActive: (dotHex, selected = activeHex) => sameHex(dotHex, selected),
    onSelectPreset: (_preset, hex) => {
      activeHex = hex;
      onChange(hex);
      updateSwatchAppearance(swatch, hex, "");
      if (hexInput) {
        hexInput.value = hex;
        hexInput.removeAttribute(ARIA_INVALID_ATTR);
      }
    },
    buildFields: ({ close, syncActiveDots }) => {
      const fields = h("div", { class: "zao-color-fields" });
      hexInput = h("input");
      hexInput.type = "text";
      hexInput.className = "zao-color-hex";
      hexInput.placeholder = placeholder;
      hexInput.maxLength = 20;
      hexInput.value = activeHex;
      hexInput.spellcheck = false;
      hexInput.setAttribute(ARIA_LABEL_ATTR, ariaLabel);

      const hint = h("span", { class: "zao-sr-only", text: "Enter #rgb or #rrggbb" });
      hint.id = `zao-hex-hint-${++hexHintSeq}`;
      hexInput.setAttribute("aria-describedby", hint.id);

      hexInput.addEventListener("input", () => {
        const v = hexInput.value.trim();
        if (isValidHex(v)) {
          activeHex = v;
          hexInput.removeAttribute(ARIA_INVALID_ATTR);
          onChange(v);
          updateSwatchAppearance(swatch, v, "");
          syncActiveDots(v);
        } else {
          hexInput.setAttribute(ARIA_INVALID_ATTR, "true");
          syncActiveDots("");
        }
      });
      hexInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          const v = hexInput.value.trim();
          if (isValidHex(v)) {
            activeHex = v;
            hexInput.removeAttribute(ARIA_INVALID_ATTR);
            onChange(v);
            updateSwatchAppearance(swatch, v, "");
            close({ restoreFocus: true });
          } else {
            hexInput.setAttribute(ARIA_INVALID_ATTR, "true");
            syncActiveDots("");
          }
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          close({ restoreFocus: true });
        }
      });
      hexInput.addEventListener("click", (e) => e.stopPropagation());
      fields.appendChild(hexInput);
      fields.appendChild(hint);
      return fields;
    },
  });
};
