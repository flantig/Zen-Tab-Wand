// Zen Tab Wand - tactile toggle switch enhancement & setting row alignment.
// Enhances native Sine checkboxes without removing or replacing their bindings.

import { ARIA_LABEL_ATTR, CONFIG, DISABLED_ATTR, h } from "./config.mjs";

const CHECKBOX_RIGHT_PREFS = [
  CONFIG.MINIMAL_STYLE_PREF,
  CONFIG.STRICT_RULES_PREF,
  CONFIG.BREAK_UP_AI_OFF_PREF,
  CONFIG.BREAK_UP_AI_ON_PREF,
  CONFIG.KEEP_COLLAPSED_PREF,
  CONFIG.SORT_BY_RULE_ORDER_PREF,
  CONFIG.PROGRESS_FILL_BY_TABS_PREF,
  CONFIG.AI_OLLAMA_WARMUP_PREF,
];

const CONTROL_ROW_PREFS = [
  CONFIG.MINIMAL_STYLE_PREF,
  CONFIG.STRICT_RULES_PREF,
  CONFIG.BREAK_UP_AI_OFF_PREF,
  CONFIG.BREAK_UP_AI_ON_PREF,
  CONFIG.KEEP_COLLAPSED_PREF,
  CONFIG.SORT_BY_RULE_ORDER_PREF,
  CONFIG.MATCH_MODE_PREF,
  CONFIG.GRADIENT_STYLE_PREF,
  CONFIG.PROGRESS_STYLE_PREF,
  CONFIG.PROGRESS_COLOR_PREF,
  CONFIG.PROGRESS_FILL_BY_TABS_PREF,
  CONFIG.AI_ENGINE_PREF,
  CONFIG.AI_TITLE_LEARNING_PREF,
  CONFIG.AI_EXISTING_BEHAVIOR_PREF,
  CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF,
  CONFIG.AI_OLLAMA_HOST_PREF,
  CONFIG.AI_OLLAMA_MODEL_PREF,
  CONFIG.AI_OLLAMA_WARMUP_PREF,
  CONFIG.AI_OLLAMA_BATCH_SIZE_PREF,
  CONFIG.AI_OLLAMA_SHARED_NAMES_LIMIT_PREF,
  CONFIG.AI_LOCAL_BATCH_SIZE_PREF,
];

const NATIVE_CHECKBOX_SELECTOR = 'input[type="checkbox"], checkbox, [role="checkbox"]';
const SWITCH_ROW_SELECTOR = ".zao-checkbox-right";

const normalizeMatchModeLabel = (row) => {
  const label = row.querySelector(".sineItemPreferenceLabel") || row.firstElementChild;
  if (!label) return;
  const titleSpan = label.querySelector?.(".zao-row-title");
  if (titleSpan) {
    titleSpan.textContent = titleSpan.textContent.replace(/^\s+/, "");
    return;
  }
  label.textContent = label.textContent.replace(/^\s+/, "");
  for (const attr of ["value", "label"]) {
    if (label.hasAttribute?.(attr)) {
      label.setAttribute(attr, label.getAttribute(attr).replace(/^\s+/, ""));
    }
  }
};

/**
 * Tag known Sine preference rows with grid-alignment classes and move checkbox
 * controls to the front of `.zao-checkbox-right` rows. Uses `findPrefRow` from
 * the caller so this module stays independent of dialog query strategy.
 */
export const alignSettingRows = (dialog, findPrefRow) => {
  if (!dialog || !findPrefRow) return;
  for (const prefName of CONTROL_ROW_PREFS) {
    const row = findPrefRow(dialog, prefName);
    if (!row) continue;
    row.classList.add("zao-control-row");
    if (prefName === CONFIG.MATCH_MODE_PREF) {
      row.classList.add("zao-match-mode-row");
      normalizeMatchModeLabel(row);
    }
  }
  for (const prefName of CHECKBOX_RIGHT_PREFS) {
    const row = findPrefRow(dialog, prefName);
    if (!row) continue;
    row.classList.add("zao-checkbox-right");
    const checkbox = row.querySelector(NATIVE_CHECKBOX_SELECTOR);
    if (checkbox) {
      checkbox.classList.add("zao-checkbox-control");
      if (row.firstElementChild !== checkbox) {
        row.insertBefore(checkbox, row.firstElementChild);
      }
    }
  }
};

const isNativeChecked = (el) =>
  Boolean(el?.checked === true || el?.getAttribute?.("checked") === "true");

const isNativeDisabled = (el) =>
  Boolean(el?.disabled === true || el?.hasAttribute?.(DISABLED_ATTR));

const isXulCheckbox = (el) => el?.localName?.toLowerCase?.() === "checkbox";

const isHtmlCheckboxInput = (el) =>
  el?.localName?.toLowerCase?.() === "input" &&
  String(el.type || el.getAttribute?.("type") || "").toLowerCase() === "checkbox";

const collectSwitchRows = (root) => {
  if (!root) return [];
  const rows = [];
  if (root.matches?.(SWITCH_ROW_SELECTOR)) rows.push(root);
  root.querySelectorAll?.(SWITCH_ROW_SELECTOR)?.forEach((row) => rows.push(row));
  return rows;
};

const syncXulSwitchButton = (nativeEl, btn) => {
  if (!nativeEl || !btn) return;
  btn.setAttribute("aria-checked", isNativeChecked(nativeEl) ? "true" : "false");
  btn.disabled = isNativeDisabled(nativeEl);
};

const labelTextForRow = (row) => {
  const lbl = row?.querySelector?.(".sineItemPreferenceLabel");
  const titleText = lbl?.querySelector?.(".zao-row-title")?.textContent?.trim?.();
  if (titleText) return titleText;
  const text = lbl?.textContent?.trim?.() || lbl?.getAttribute?.("value")?.trim?.() || "";
  return text;
};

// Observe the existing native control again after a detached row is reinserted.
const observeXulSwitch = (row, nativeEl, btn) => {
  if (!globalThis.MutationObserver || row._zaoSwObserver || !btn) return;
  const observer = new globalThis.MutationObserver(() => syncXulSwitchButton(nativeEl, btn));
  observer.observe(nativeEl, {
    attributes: true,
    attributeFilter: ["checked", DISABLED_ATTR],
  });
  row._zaoSwObserver = observer;
};

/**
 * Upgrade native checkbox controls inside `.zao-checkbox-right` rows to
 * tactile pill switches without removing Sine's native bindings. HTML
 * `<input type="checkbox">` gets `.zao-sw-input` directly; XUL `<checkbox>`
 * is hidden off-screen and paired with a sibling `role="switch"` button
 * synced by a `MutationObserver` stored on `row._zaoSwObserver`.
 */
export const installTactileSwitches = (root) => {
  for (const row of collectSwitchRows(root)) {
    const nativeEl = row.querySelector?.(NATIVE_CHECKBOX_SELECTOR);
    if (!nativeEl) continue;

    if (row._zaoSwInstalled) {
      if (isXulCheckbox(nativeEl)) {
        const btn = row.querySelector(".zao-sw-btn");
        syncXulSwitchButton(nativeEl, btn);
        observeXulSwitch(row, nativeEl, btn);
      } else if (isHtmlCheckboxInput(nativeEl)) {
        nativeEl.classList.add("zao-sw-input");
      }
      continue;
    }

    if (isHtmlCheckboxInput(nativeEl)) {
      nativeEl.classList.add("zao-sw-input");
      row._zaoSwInstalled = true;
      continue;
    }

    if (!isXulCheckbox(nativeEl)) continue;

    nativeEl.classList.add("zao-native-sw-hidden");
    nativeEl.setAttribute("aria-hidden", "true");
    nativeEl.tabIndex = -1;

    const btn = h("button", { class: "zao-sw-btn" });
    btn.type = "button";
    btn.setAttribute("role", "switch");
    const labelText = labelTextForRow(row);
    if (labelText) btn.setAttribute(ARIA_LABEL_ATTR, labelText);
    syncXulSwitchButton(nativeEl, btn);

    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (isNativeDisabled(nativeEl)) return;
      nativeEl.click();
      syncXulSwitchButton(nativeEl, btn);
    });

    observeXulSwitch(row, nativeEl, btn);

    if (nativeEl.parentNode) {
      nativeEl.parentNode.insertBefore(btn, nativeEl.nextSibling);
    } else {
      row.appendChild(btn);
    }
    row._zaoSwInstalled = true;
  }
};

/**
 * Re-sync tactile switch classes and XUL sibling `role="switch"` button
 * states (`aria-checked` and `disabled`) from native Sine controls.
 */
export const syncTactileSwitches = (root) => {
  for (const row of collectSwitchRows(root)) {
    const nativeEl = row.querySelector?.(NATIVE_CHECKBOX_SELECTOR);
    if (!nativeEl) continue;

    if (isXulCheckbox(nativeEl)) {
      syncXulSwitchButton(nativeEl, row.querySelector?.(".zao-sw-btn"));
    } else if (isHtmlCheckboxInput(nativeEl)) {
      nativeEl.classList.add("zao-sw-input");
    }
  }
};

/**
 * Disconnect any `MutationObserver` instances attached to XUL checkbox rows
 * by `installTactileSwitches` so closed dialogs do not leak observers.
 */
export const teardownTactileSwitches = (root) => {
  for (const row of collectSwitchRows(root)) {
    if (row._zaoSwObserver) {
      row._zaoSwObserver.disconnect();
      row._zaoSwObserver = null;
    }
  }
};
