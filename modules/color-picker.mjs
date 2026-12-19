// Zen Tab Wand — color picker UI used inside the settings widget rows.
// Includes the swatch, the popover with 9 Zen presets + a hex input, and a runtime
// fetch of Zen's actual rendered palette so swatches match the live theme.

import {
  ARIA_INVALID_ATTR,
  ARIA_LABEL_ATTR,
  CONFIG,
  DEFAULT_PROGRESS_COLOR,
  LOG,
  PRESET_COLORS,
  HEX_BY_NAME,
  h,
  bgForName,
  isZenColorName,
  isValidHex,
} from "./config.mjs";

let activePopoverCleanup = null;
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

const swatchBackground = (color) => {
  if (color && isZenColorName(color)) {
    return bgForName(color);
  }
  if (color && isValidHex(color)) return color;
  return "";
};

export const updateSwatchAppearance = (swatch, color, color2) => {
  const bg1 = swatchBackground(color);
  const bg2 = swatchBackground(color2);
  if (!bg1 && !bg2) {
    swatch.style.background = "";
    swatch.classList.add("zao-swatch-empty");
    swatch.title = "Click to pick a color";
    return;
  }
  swatch.classList.remove("zao-swatch-empty");
  swatch.style.background = bg1 && bg2 ? `linear-gradient(90deg, ${bg1}, ${bg2})` : (bg1 || bg2);
  swatch.title = bg1 && bg2 ? `Gradient: ${color} to ${color2}` : `Color: ${color || color2}`;
};

/**
 * Open a shared color popover shell anchored to `swatch`.
 * Removes any existing popover, renders keyboard-accessible preset dots from
 * `PRESET_COLORS`, appends inside `.sineItemPreferenceDialog` (for top-layer
 * modal stacking), clamps fixed coordinates to the viewport, and wires
 * outside-click and Escape dismissal.
 */
const openPopoverShell = (swatch, { getPresetValue, getPresetBackground, isPresetActive, onSelectPreset, buildFields }) => {
  if (activePopoverCleanup) activePopoverCleanup();
  document.querySelectorAll(".zao-color-popover").forEach((p) => p.remove());

  const pop = h("div");
  pop.className = "zao-color-popover";

  const presets = h("div");
  presets.className = "zao-presets";

  let closed = false;
  const closeIfOutside = (e) => {
    if (!pop.contains(e.target) && e.target !== swatch) close();
  };
  const onKey = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close({ restoreFocus: true });
    }
  };
  const cleanup = () => {
    closed = true;
    pop.remove();
    document.removeEventListener("mousedown", closeIfOutside, true);
    document.removeEventListener("keydown", onKey, true);
    if (activePopoverCleanup === cleanup) activePopoverCleanup = null;
  };
  activePopoverCleanup = cleanup;
  const close = ({ restoreFocus = false } = {}) => {
    if (closed) return;
    cleanup();
    if (restoreFocus) swatch?.focus?.();
  };

  const syncActiveDots = (selectedValue) => {
    presets.querySelectorAll(".zao-preset").forEach((p) => {
      const active = isPresetActive(p.dataset.zaoColor, selectedValue);
      p.classList.toggle("zao-preset-active", active);
      p.setAttribute("aria-pressed", active ? "true" : "false");
    });
  };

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

  const fields = buildFields({ close, syncActiveDots });
  if (fields) pop.appendChild(fields);

  // Append INSIDE the dialog (not document.body) so the popover shares the
  // top-layer that .showModal() creates. Anything outside the dialog gets hidden
  // by the modal backdrop.
  const dialog = swatch.closest(".sineItemPreferenceDialog") || document.body;
  dialog.appendChild(pop);

  // Position above the swatch (fixed coords, relative to viewport), clamped so
  // the popover never clips off the right or bottom edge on narrow viewports.
  const r = swatch.getBoundingClientRect();
  const popRect = pop.getBoundingClientRect();
  const gap = CONFIG.POPOVER_GAP_PX;
  const viewW = document.documentElement?.clientWidth || window.innerWidth || 0;
  const maxLeft = viewW > 0 ? Math.max(gap, viewW - popRect.width - gap) : r.left;
  pop.style.left = `${Math.min(Math.max(gap, r.left), maxLeft)}px`;
  const aboveTop = r.top - popRect.height - gap;
  pop.style.top = `${aboveTop >= gap ? aboveTop : r.bottom + gap}px`;

  const focusTarget =
    pop.querySelector?.("input") ||
    presets.querySelector?.(".zao-preset-active") ||
    presets.querySelector?.(".zao-preset");
  focusTarget?.focus?.({ preventScroll: true });

  setTimeout(() => {
    if (!closed) {
      document.addEventListener("mousedown", closeIfOutside, true);
      document.addEventListener("keydown", onKey, true);
    }
  }, 0);

  return { pop, presets, close, syncActiveDots };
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
