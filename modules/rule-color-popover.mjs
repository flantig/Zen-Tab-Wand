// Zen Tab Wand - 3-stop filled-swatch gradient popover for rule rows.
// Builds on openPopoverShell from color-picker.mjs without modifying it.

import {
  ARIA_INVALID_ATTR,
  ARIA_LABEL_ATTR,
  ARIA_PRESSED_ATTR,
  ZEN_COLOR_NAMES,
  bgForName,
  buildGradientCss,
  getRuleStops,
  h,
  isValidHex,
  isZenColorName,
} from "./config.mjs";
import {
  openPopoverShell,
  swatchBackground,
  updateSwatchAppearance,
} from "./color-picker.mjs";
import { svgIcon } from "./svg-icons.mjs";

const STOP_KEYS = ["color", "color2", "color3"];
const MAX_STOPS = STOP_KEYS.length;
const EMPTY_CLASS = "is-empty";

// Complementary Zen preset order for newly added stops. Filtered against
// ZEN_COLOR_NAMES so we never emit hardcoded hex values or unknown names.
const COMPLEMENTARY_PRESET_ORDER = [
  "purple",
  "cyan",
  "orange",
  "green",
  "pink",
  "yellow",
  "blue",
  "red",
  "gray",
].filter((name) => ZEN_COLOR_NAMES.has(name));

const isNonEmpty = (value) => typeof value === "string" && value.trim() !== "";

const clearContainer = (el) => {
  while (el.children?.length) {
    el.children[el.children.length - 1].remove();
  }
};

// `label` is plain text, or an icon name ("x" | "plus") rendered as an SVG so it centers exactly.
const createButton = (className, label, ariaLabel, { icon } = {}) => {
  const btn = h("button", { class: className, text: icon ? null : label });
  if (icon) btn.appendChild(svgIcon(icon));
  btn.type = "button";
  if (ariaLabel) btn.setAttribute(ARIA_LABEL_ATTR, ariaLabel);
  return btn;
};

const clampActiveStop = (rule, idx) => {
  let next = Math.max(0, Math.min(MAX_STOPS - 1, idx));
  while (next > 0 && !isNonEmpty(rule[STOP_KEYS[next]])) {
    next -= 1;
  }
  return next;
};

/**
 * Pick the first Zen preset name from the complementary order not already used
 * in `existingStops` (case-insensitive, trimmed). Falls back to the first entry
 * in the order if every preset name is already present.
 */
export const pickComplementaryPreset = (existingStops) => {
  const used = new Set(
    (existingStops || [])
      .map((value) => (typeof value === "string" ? value.trim().toLowerCase() : ""))
      .filter(Boolean),
  );
  return (
    COMPLEMENTARY_PRESET_ORDER.find((name) => !used.has(name)) ||
    COMPLEMENTARY_PRESET_ORDER[0]
  );
};

/**
 * Remove a gradient stop at index 1 or 2, shifting `color3` into `color2` when
 * removing stop 1 so remaining stops stay compact. Index 0 is a deliberate no-op
 * because stop 0 has no remove button; use `clearRuleColor` to clear it.
 */
export const removeRuleStop = (rule, idx) => {
  if (!rule || (idx !== 1 && idx !== 2)) return false;
  if (idx === 1) {
    if (rule.color3) {
      rule.color2 = rule.color3;
      delete rule.color3;
    } else {
      delete rule.color2;
    }
    return true;
  }
  delete rule.color3;
  return true;
};

/**
 * Clear rule colors according to `gradientStyle`. In `"none"` mode, removes only
 * `rule.color` so saved `color2`/`color3` gradient stops stay intact in storage;
 * in any gradient mode, removes all three stop keys.
 */
export const clearRuleColor = (rule, gradientStyle) => {
  if (!rule) return;
  delete rule.color;
  if (gradientStyle !== "none") {
    delete rule.color2;
    delete rule.color3;
  }
};

/**
 * Open the rule color popover anchored to `swatch`. When `gradientStyle` is not
 * `"none"`, mounts a live `.grad-preview-bar` and sibling stop-slot buttons
 * (zero nested buttons) above the preset dots, and switches the action button
 * between "Remove stop" and "Clear color". In `"none"` mode, edits `rule.color`
 * only and leaves saved secondary stops untouched.
 */
export const openRuleColorPopover = (
  rule,
  swatch,
  { gradientStyle = "none", minimalStyle = false, onChange } = {},
) => {
  const isGradient = gradientStyle !== "none";
  let activeIdx = 0;
  let gradContainer = null;
  let shell = null;
  let previewBar = null;

  const getActiveKey = () => STOP_KEYS[activeIdx] || "color";
  const getActiveValue = () => rule[getActiveKey()] || "";
  const getActionLabel = () => {
    if (!isGradient) return "Clear";
    return activeIdx > 0 ? "Remove stop" : "Clear color";
  };
  const getInputAriaLabel = () =>
    isGradient ? `Stop ${activeIdx + 1} color or hex` : "Rule color or hex";

  const commitChange = () => {
    onChange?.();
    updateSwatchAppearance(swatch, rule, gradientStyle);
  };

  const paintPreviewBar = (bar) => {
    const resolvedBgs = getRuleStops(rule).map(swatchBackground).filter(Boolean);
    const gradientCss = buildGradientCss(resolvedBgs, gradientStyle);
    if (gradientCss) {
      bar.style.background = gradientCss;
      bar.classList.remove(EMPTY_CLASS);
    } else if (resolvedBgs.length === 1) {
      bar.style.background = resolvedBgs[0];
      bar.classList.remove(EMPTY_CLASS);
    } else {
      bar.style.background = "";
      bar.classList.add(EMPTY_CLASS);
    }
  };

  const stopRemoveHandler = (idx, syncActiveDots, refreshFields) => (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!removeRuleStop(rule, idx)) return;
    if (activeIdx === idx) {
      activeIdx = clampActiveStop(rule, idx - 1);
    } else if (activeIdx > idx) {
      activeIdx = clampActiveStop(rule, activeIdx - 1);
    }
    commitChange();
    renderTop(syncActiveDots, refreshFields);
    syncActiveDots(getActiveValue());
    refreshFields();
  };

  const renderTop = (syncActiveDots, refreshFields) => {
    if (!isGradient || !gradContainer) return;
    clearContainer(gradContainer);

    previewBar = h("div", { class: "grad-preview-bar" });
    previewBar.setAttribute(ARIA_LABEL_ATTR, "Gradient preview");
    paintPreviewBar(previewBar);
    gradContainer.appendChild(previewBar);

    const stopsRow = h("div", { class: "grad-stops-row" });

    for (let idx = 0; idx < MAX_STOPS; idx += 1) {
      const value = rule[STOP_KEYS[idx]] || "";
      const visible = idx === 0 || idx === activeIdx || isNonEmpty(value);
      if (!visible) continue;

      const slot = h("div", { class: "grad-stop-slot" });
      slot.dataset.stopIdx = String(idx);
      if (idx === activeIdx) slot.classList.add("is-active");

      const bg = swatchBackground(value);
      const label = value
        ? `Edit stop ${idx + 1}: ${value}`
        : `Edit stop ${idx + 1}: empty`;
      const stopBtn = createButton("grad-stop-swatch", "", label);
      stopBtn.setAttribute(ARIA_PRESSED_ATTR, idx === activeIdx ? "true" : "false");
      if (bg) {
        stopBtn.style.background = bg;
      } else {
        stopBtn.classList.add(EMPTY_CLASS);
      }
      stopBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        activeIdx = idx;
        renderTop(syncActiveDots, refreshFields);
        syncActiveDots(getActiveValue());
        refreshFields();
      });
      slot.appendChild(stopBtn);

      // Keep remove button as a sibling inside .grad-stop-slot (never nested).
      if (idx > 0) {
        const removeBtn = createButton(
          "grad-stop-remove",
          "",
          `Remove stop ${idx + 1}`,
          { icon: "x" },
        );
        removeBtn.addEventListener(
          "click",
          stopRemoveHandler(idx, syncActiveDots, refreshFields),
        );
        slot.appendChild(removeBtn);
      }

      stopsRow.appendChild(slot);
    }

    if (getRuleStops(rule).length < MAX_STOPS) {
      const addBtn = createButton("grad-add-stop", "", "Add gradient stop", { icon: "plus" });
      addBtn.title = "Add gradient stop";
      addBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const nextKey = STOP_KEYS.find((key) => !isNonEmpty(rule[key]));
        if (!nextKey) return;
        rule[nextKey] = pickComplementaryPreset(getRuleStops(rule));
        activeIdx = STOP_KEYS.indexOf(nextKey);
        commitChange();
        renderTop(syncActiveDots, refreshFields);
        syncActiveDots(getActiveValue());
        refreshFields();
      });
      stopsRow.appendChild(addBtn);
    }

    gradContainer.appendChild(stopsRow);
  };

  const syncTopFromShell = () => {
    if (!shell) return;
    renderTop(shell.syncActiveDots, shell.refreshFields);
  };

  const className = minimalStyle
    ? "zao-rule-popover zao-rule-popover-minimal"
    : "zao-rule-popover";

  shell = openPopoverShell(swatch, {
    className,
    getPresetValue: (preset) => preset.name,
    getPresetBackground: (preset) => bgForName(preset.name),
    isPresetActive: (dotValue, selected = getActiveValue()) => dotValue === selected,
    onSelectPreset: (_preset, name) => {
      rule[getActiveKey()] = name;
      commitChange();
      syncTopFromShell();
      shell?.refreshFields();
    },
    buildTop: ({ container, close, syncActiveDots, refreshFields }) => {
      const titleRow = h("div", { class: "pop-title" });
      titleRow.appendChild(
        h("span", { text: `${(rule.name || "").trim() || "Group"} color` }),
      );
      const closeBtn = createButton("zao-pop-close", "", "Close color picker", { icon: "x" });
      closeBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        close({ restoreFocus: true });
      });
      titleRow.appendChild(closeBtn);
      container.appendChild(titleRow);

      if (minimalStyle) {
        container.appendChild(
          h("div", {
            class: "zao-pop-minimal-hint",
            text: "Minimal style is on; saved colors apply when turned off.",
          }),
        );
      }

      if (isGradient) {
        gradContainer = h("div", { class: "zao-pop-grad-area" });
        container.appendChild(gradContainer);
        renderTop(syncActiveDots, refreshFields);
      }
    },
    buildFields: ({ close, syncActiveDots }) => {
      const el = h("div", { class: "hex-row" });

      const hexInput = h("input", { class: "zao-color-hex" });
      hexInput.type = "text";
      hexInput.placeholder = "#hex or name";
      hexInput.value = getActiveValue();
      hexInput.spellcheck = false;
      hexInput.setAttribute(ARIA_LABEL_ATTR, getInputAriaLabel());

      const actionBtn = createButton("grad-action-btn", getActionLabel());

      const refreshFields = () => {
        hexInput.value = getActiveValue();
        hexInput.removeAttribute(ARIA_INVALID_ATTR);
        hexInput.setAttribute(ARIA_LABEL_ATTR, getInputAriaLabel());
        actionBtn.textContent = getActionLabel();
      };

      hexInput.addEventListener("input", () => {
        const v = hexInput.value.trim();
        const key = getActiveKey();
        if (v === "") {
          if (isGradient && activeIdx === 1 && isNonEmpty(rule.color3)) {
            removeRuleStop(rule, 1);
            activeIdx = clampActiveStop(rule, activeIdx);
            hexInput.removeAttribute(ARIA_INVALID_ATTR);
            commitChange();
            renderTop(syncActiveDots, refreshFields);
            syncActiveDots(getActiveValue());
            refreshFields();
          } else {
            delete rule[key];
            hexInput.removeAttribute(ARIA_INVALID_ATTR);
            commitChange();
            renderTop(syncActiveDots, refreshFields);
            syncActiveDots("");
          }
        } else if (isValidHex(v) || isZenColorName(v)) {
          rule[key] = v;
          hexInput.removeAttribute(ARIA_INVALID_ATTR);
          commitChange();
          renderTop(syncActiveDots, refreshFields);
          syncActiveDots(v);
        } else {
          hexInput.setAttribute(ARIA_INVALID_ATTR, "true");
          syncActiveDots("");
        }
      });

      hexInput.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        close({ restoreFocus: true });
      });
      hexInput.addEventListener("click", (e) => e.stopPropagation());

      actionBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (isGradient && activeIdx > 0) {
          if (!removeRuleStop(rule, activeIdx)) return;
          activeIdx = clampActiveStop(rule, activeIdx - 1);
        } else {
          clearRuleColor(rule, gradientStyle);
          activeIdx = 0;
        }
        commitChange();
        renderTop(syncActiveDots, refreshFields);
        syncActiveDots(getActiveValue());
        refreshFields();
      });

      el.appendChild(hexInput);
      el.appendChild(actionBtn);
      return { el, onRefresh: refreshFields };
    },
  });

  return shell;
};
