// Zen Tab Wand - settings section headers, support button, and 4-tab shell.
// Organizes Sine's flat preference list into segmented tabs while keeping
// Group Rules pinned above the tab bar and never removing native nodes.

import { CONFIG, PREF_HIDDEN_CLASS, h } from "./config.mjs";
import { svgIcon } from "./svg-icons.mjs";

export const DIALOG_BOTTOM_PAD = 16;
export const DIALOG_TOP_CLEARANCE = 64;

/**
 * Smoothly scroll Sine's settings <dialog> down until `bottomTargetEl` (a menu,
 * opened drawer or tab panel) is visible, never pushing `topAnchorEl` under the
 * title bar. Does nothing when it already fits.
 */
export const scrollRangeNow = (dialog, topAnchorEl, bottomTargetEl) => {
  if (!dialog?.isConnected || !topAnchorEl?.isConnected || !bottomTargetEl?.isConnected) return;
  if (!dialog.getBoundingClientRect) return;
  const dialogRect = dialog.getBoundingClientRect();
  const topRect = topAnchorEl.getBoundingClientRect();
  const bottomRect = bottomTargetEl.getBoundingClientRect();
  if (!dialogRect.height || !bottomRect.height) return;

  const overflowBottom = bottomRect.bottom - (dialogRect.bottom - DIALOG_BOTTOM_PAD);
  if (overflowBottom <= 0) return;

  const maxDown = Math.max(0, topRect.top - (dialogRect.top + DIALOG_TOP_CLEARANCE));
  const delta = Math.min(overflowBottom, maxDown);
  if (delta <= 0) return;

  if (dialog.scrollBy) {
    const calm = dialog.ownerDocument?.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    dialog.scrollBy({ top: delta, behavior: calm ? "auto" : "smooth" });
  } else {
    dialog.scrollTop += delta;
  }
};

export const nextFrame = (fn) => {
  if (globalThis.requestAnimationFrame) requestAnimationFrame(fn);
  else setTimeout(fn, 0);
};

export const SEPARATOR_LABEL_SELECTOR = ".separator-label";

export const SECTION_LABELS = {
  GROUP_RULES: "Group Rules",
  SKIP_DOMAINS: "Skip Domains",
  BACKUP_RESTORE: "Backup & Restore",
  LOOK_AND_FEEL: "Look & Feel",
  AI_SORTING: "AI Sorting",
};

// Inline section descriptions injected as siblings AFTER a Sine separator.
// Paragraph-length text breaks Sine's bold separator header layout, so each
// entry is rendered as a sibling description div: [labelPrefix, description].
export const SETTINGS_TABS = [
  { id: "appearance", label: "Appearance" },
  { id: "rules", label: "Rule Behavior" },
  { id: "ai", label: SECTION_LABELS.AI_SORTING },
  { id: "data", label: "Data & Skip" },
];

const MOVED_SEPARATOR_PREFIXES = [
  SECTION_LABELS.SKIP_DOMAINS,
  SECTION_LABELS.BACKUP_RESTORE,
  SECTION_LABELS.LOOK_AND_FEEL,
  SECTION_LABELS.AI_SORTING,
];

let lastActiveTab = SETTINGS_TABS[0].id;

/**
 * Tag each Sine separator outer container with `.zao-section-header-row` so
 * CSS can style rows without altering XUL `<label>` layout behavior.
 */
export const tagSeparatorContainers = (dialog) => {
  for (const lbl of dialog.querySelectorAll(SEPARATOR_LABEL_SELECTOR)) {
    const container = lbl.closest("vbox") || lbl.parentElement;
    container?.classList?.add("zao-section-header-row");
  }
};

/**
 * Locate a Sine separator outer container by its visible label prefix.
 */
export const findSeparatorContainer = (dialog, prefix) => {
  for (const lbl of dialog.querySelectorAll(SEPARATOR_LABEL_SELECTOR)) {
    if (lbl.textContent.trim().startsWith(prefix)) {
      return lbl.closest("vbox") || lbl.parentElement;
    }
  }
  return null;
};

/**
 * Insert `newNode` immediately after `refNode` within `parent`, or at the
 * start of `parent` if `refNode` is absent or not a direct child.
 */
export const insertAfter = (parent, newNode, refNode) => {
  if (refNode && refNode.parentNode === parent) {
    parent.insertBefore(newNode, refNode.nextSibling);
  } else {
    parent.insertBefore(newNode, parent.firstChild);
  }
};

/**
 * Open `url` in a new browser tab. A plain link or window.open from
 * about:preferences leaves a blank tab, so the browser window opens it.
 */
export const openWebTab = (url) => {
  try {
    const browserWin = Services.wm.getMostRecentWindow("navigator:browser");
    if (browserWin?.openTrustedLinkIn) {
      browserWin.openTrustedLinkIn(url, "tab");
      return;
    }
  } catch {}
  window.open(url, "_blank", "noopener,noreferrer");
};

/**
 * Add the Support button into Sine's dialog top bar while keeping the native
 * Close button as the default autofocus target for Enter/Space safety.
 */
export const injectSupportButton = (dialog) => {
  const topBar = dialog.querySelector(".sineItemPreferenceDialogTopBar");
  if (!topBar || topBar.querySelector(".zao-support-btn")) return;

  const btn = h("button", { class: "zao-support-btn" });
  btn.type = "button";
  btn.title = `Support Zen Tab Wand (${CONFIG.DONATE_URL})`;

  const heart = h("span", { class: "zao-support-heart", text: "\u2665" });
  heart.setAttribute("aria-hidden", "true");
  btn.appendChild(heart);
  btn.appendChild(document.createTextNode("Support"));

  btn.addEventListener("click", () => openWebTab(CONFIG.DONATE_URL));

  const titleEl = topBar.querySelector(":scope > h3");
  const closeBtn = topBar.querySelector(":scope > button");
  if (closeBtn && !dialog.querySelector("[autofocus]")) closeBtn.autofocus = true;
  if (titleEl) {
    topBar.insertBefore(btn, titleEl.nextSibling);
  } else if (closeBtn) {
    topBar.insertBefore(btn, closeBtn);
  } else {
    topBar.appendChild(btn);
  }
};

const isValidTabId = (id) => SETTINGS_TABS.some((tab) => tab.id === id);

const appendIfPresent = (panel, node) => {
  if (panel && node) panel.appendChild(node);
};

const hideMovedSeparators = (dialog, lookupSeparator) => {
  for (const prefix of MOVED_SEPARATOR_PREFIXES) {
    const sep = lookupSeparator(dialog, prefix);
    if (!sep) continue;
    sep.classList.add(PREF_HIDDEN_CLASS);
  }
};

const wireTabKeyboard = (tabBar, buttons, activateTab) => {
  tabBar.addEventListener("keydown", (e) => {
    const currentIdx = buttons.indexOf(document.activeElement);
    if (currentIdx === -1) return;

    let nextIdx = -1;
    switch (e.key) {
      case "ArrowRight":
        nextIdx = (currentIdx + 1) % buttons.length;
        break;
      case "ArrowLeft":
        nextIdx = (currentIdx - 1 + buttons.length) % buttons.length;
        break;
      case "Home":
        nextIdx = 0;
        break;
      case "End":
        nextIdx = buttons.length - 1;
        break;
      default:
        return;
    }

    e.preventDefault();
    const targetBtn = buttons[nextIdx];
    activateTab(targetBtn.dataset.zaoTab, { focus: true });
  });
};

/**
 * Split a Sine preference row's `"Title - description"` (hyphen or long-dash)
 * or `"Title (description)"` label text into `.zao-row-title` and `.zao-row-desc`
 * spans inside the existing label element so Sine's native bindings stay intact.
 * Idempotent: returns early if `.zao-row-title` is already mounted.
 */
export const splitRowLabel = (row) => {
  if (!row) return;
  const label =
    row.querySelector?.(".sineItemPreferenceLabel") ||
    row.querySelector?.(".zao-action-pref-title");
  if (!label || label.querySelector?.(".zao-row-title")) return;

  const raw = (label.textContent || label.getAttribute?.("value") || "").trim();
  if (!raw) return;

  let title = raw;
  let desc = "";
  const dashMatch = raw.match(/^(.+?)\s+(?:\u2014|\u2013|-)\s+(.+)$/);
  if (dashMatch) {
    title = dashMatch[1].trim();
    desc = dashMatch[2].trim();
  } else {
    const parenMatch = raw.match(/^([^(]+?)\s+\(([^)]+)\)$/);
    if (parenMatch) {
      title = parenMatch[1].trim();
      desc = parenMatch[2].trim();
    }
  }

  if (desc) {
    desc = desc.charAt(0).toUpperCase() + desc.slice(1);
  }

  if (label.hasAttribute?.("value")) {
    label.removeAttribute("value");
  }
  const titleSpan = h("span", { class: "zao-row-title", text: title });
  const parts = [titleSpan];
  if (desc) {
    parts.push(h("span", { class: "zao-row-desc", text: desc }));
  }
  label.replaceChildren(...parts);
};

const appendRowToList = (list, node) => {
  if (!list || !node) return;
  splitRowLabel(node);
  list.appendChild(node);
};

/**
 * Collapsed `<details>` drawer with a summary title, side note and chevron.
 * Callers fill `body`, a card list, and may reword `title` and `meta` later.
 */
export const makeDrawer = (titleText = "") => {
  const drawer = h("details", { class: "zao-ai-drawer" });
  const summary = h("summary", { class: "zao-ai-drawer-summary" });
  const text = h("span", { class: "zao-ai-drawer-text" });
  const title = h("span", { class: "zao-ai-drawer-title", text: titleText });
  const meta = h("span", { class: "zao-ai-drawer-meta" });
  text.appendChild(title);
  text.appendChild(meta);
  const chev = h("span", { class: "zao-ai-drawer-chev" });
  chev.appendChild(svgIcon("chev"));
  chev.setAttribute("aria-hidden", "true");
  summary.appendChild(text);
  summary.appendChild(chev);
  const body = h("div", { class: "zao-ai-drawer-body zao-glist" });
  drawer.appendChild(summary);
  drawer.appendChild(body);
  return { drawer, title, meta, body };
};

const makeCardGroup = (headingText, rows) => {
  const wrap = h("div", { class: "zao-group-section" });
  if (headingText) {
    wrap.appendChild(h("p", { class: "zao-ghead", text: headingText }));
  }
  const list = h("div", { class: "zao-glist" });
  for (const row of rows) {
    appendRowToList(list, row);
  }
  wrap.appendChild(list);
  return { wrap, list };
};

const makeDataHeader = (titleText, descNodeOrText) => {
  const head = h("div", { class: "zao-gi-t" });
  head.appendChild(h("span", { class: "zao-row-title", text: titleText }));
  if (typeof descNodeOrText === "string" && descNodeOrText) {
    head.appendChild(h("span", { class: "zao-row-desc", text: descNodeOrText }));
  } else if (descNodeOrText && typeof descNodeOrText === "object") {
    head.appendChild(descNodeOrText);
  }
  return head;
};

const styleGroupRulesHeader = (dialog, lookupSeparator) => {
  const groupSep = lookupSeparator(dialog, SECTION_LABELS.GROUP_RULES);
  if (!groupSep) return;
  groupSep.classList.add("zao-rules-section-bar");
  if (!groupSep.querySelector(".zao-section-meta")) {
    groupSep.appendChild(
      h("span", { class: "zao-section-meta", text: "Changes save instantly" }),
    );
  }
};

/**
 * Mount the 4-tab segmented settings bar and reparent existing Sine rows and
 * widgets into grouped `.zao-glist` card stacks (never cloning). Marks
 * `dialog.dataset.zaoTabsMounted` so `prefs-ai-panel.mjs` becomes the sole
 * visibility owner for AI rows, and hides moved Sine separators via
 * `PREF_HIDDEN_CLASS` without removing them.
 */
export const installSettingsTabs = (
  dialog,
  {
    aiPanel,
    customIconsEditor,
    skipEditor,
    backupSection,
    findPrefRow,
    findSeparatorContainer: findSepFn,
  } = {},
) => {
  if (!dialog || dialog.querySelector(".zao-tab-bar")) return;
  const content = dialog.querySelector(".sineItemPreferenceDialogContent");
  if (!content) return;

  const lookupSeparator = findSepFn || findSeparatorContainer;
  const activeInitial = isValidTabId(lastActiveTab) ? lastActiveTab : SETTINGS_TABS[0].id;

  const divider = h("hr", { class: "zao-rules-divider" });
  const tabBar = h("div", { class: "zao-tab-bar" });
  tabBar.setAttribute("role", "tablist");
  tabBar.setAttribute("aria-label", "Settings sections");

  const panelsWrap = h("div", { class: "zao-tab-panels" });
  const buttons = [];
  const panelById = new Map();

  const activateTab = (tabId, { focus = false } = {}) => {
    if (!isValidTabId(tabId)) return;
    lastActiveTab = tabId;
    for (const btn of buttons) {
      const selected = btn.dataset.zaoTab === tabId;
      btn.setAttribute("aria-selected", selected ? "true" : "false");
      btn.tabIndex = selected ? 0 : -1;
      if (selected && focus) btn.focus();
    }
    for (const [id, panel] of panelById) {
      panel.hidden = id !== tabId;
    }
  };

  const reveal = (top, bottom) => nextFrame(() => scrollRangeNow(dialog, top, bottom));
  // Only a user's tab choice scrolls; the initial activation leaves the page still.
  const chooseTab = (tabId, options) => {
    activateTab(tabId, options);
    reveal(tabBar, panelsWrap);
  };
  // `toggle` does not bubble, so capture it to cover every drawer in the panels.
  panelsWrap.addEventListener("toggle", ({ target }) => {
    if (target.open) reveal(target, target);
  }, true);

  for (const tab of SETTINGS_TABS) {
    const btn = h("button", { class: "zao-tab-btn", text: tab.label });
    btn.type = "button";
    btn.id = `zao-tab-${tab.id}`;
    btn.dataset.zaoTab = tab.id;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-controls", `zao-panel-${tab.id}`);
    btn.addEventListener("click", () => chooseTab(tab.id));
    tabBar.appendChild(btn);
    buttons.push(btn);

    const panel = h("div", { class: "zao-tab-panel" });
    panel.id = `zao-panel-${tab.id}`;
    panel.dataset.zaoPanel = tab.id;
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", btn.id);
    panelsWrap.appendChild(panel);
    panelById.set(tab.id, panel);
  }

  wireTabKeyboard(tabBar, buttons, chooseTab);

  // Anchor divider + tab bar directly beneath the pinned Group Rules editor.
  const rulesEditor = dialog.querySelector(".zao-rules-editor");
  let anchor = rulesEditor && rulesEditor.parentNode === content ? rulesEditor : null;
  if (!anchor) {
    const groupSep = lookupSeparator(dialog, SECTION_LABELS.GROUP_RULES);
    if (groupSep?.parentNode === content) {
      anchor = groupSep;
    }
  }
  insertAfter(content, panelsWrap, anchor);
  insertAfter(content, tabBar, anchor);
  insertAfter(content, divider, anchor);

  const rowFor = (prefName) => (findPrefRow ? findPrefRow(dialog, prefName) : null);

  const appearancePanel = panelById.get("appearance");
  const groupAppearance = makeCardGroup("Group appearance", [
    rowFor(CONFIG.MINIMAL_STYLE_PREF),
    rowFor(CONFIG.GRADIENT_STYLE_PREF),
    customIconsEditor,
  ]);
  const progressGroup = makeCardGroup("Progress indicator", [
    rowFor(CONFIG.PROGRESS_STYLE_PREF),
    rowFor(CONFIG.PROGRESS_COLOR_PREF),
    rowFor(CONFIG.PROGRESS_FILL_BY_TABS_PREF),
  ]);
  appearancePanel.appendChild(groupAppearance.wrap);
  appearancePanel.appendChild(progressGroup.wrap);

  const rulesPanel = panelById.get("rules");
  const ruleBehaviorList = h("div", { class: "zao-glist" });
  appendRowToList(ruleBehaviorList, rowFor(CONFIG.SORT_BY_RULE_ORDER_PREF));
  appendRowToList(ruleBehaviorList, rowFor(CONFIG.STRICT_RULES_PREF));
  appendRowToList(ruleBehaviorList, rowFor(CONFIG.MATCH_MODE_PREF));
  rulesPanel.appendChild(ruleBehaviorList);
  const breakUp = makeDrawer("Remove groups that have no rule");
  for (const pref of [CONFIG.BREAK_UP_AI_OFF_PREF, CONFIG.BREAK_UP_AI_ON_PREF, CONFIG.KEEP_COLLAPSED_PREF]) {
    appendRowToList(breakUp.body, rowFor(pref));
  }
  rulesPanel.appendChild(breakUp.drawer);

  const aiTabPanel = panelById.get("ai");
  appendIfPresent(aiTabPanel, aiPanel);

  const dataPanel = panelById.get("data");
  const dataList = h("div", { class: "zao-glist" });
  if (skipEditor) {
    const skipCard = h("div", { class: "zao-gi is-stack zao-skip-card" });
    skipCard.appendChild(
      makeDataHeader(
        SECTION_LABELS.SKIP_DOMAINS,
        "Moved to the top, above groups, on each click.",
      ),
    );
    skipCard.appendChild(skipEditor);
    dataList.appendChild(skipCard);
  }
  if (backupSection) {
    const backupCard = h("div", { class: "zao-gi zao-backup-card" });
    const summaryEl = backupSection.querySelector?.(".zao-backup-summary");
    if (!backupSection.querySelector?.(".zao-gi-t")) {
      const head = makeDataHeader(SECTION_LABELS.BACKUP_RESTORE, summaryEl || "");
      backupSection.insertBefore(head, backupSection.firstChild);
    }
    backupCard.appendChild(backupSection);
    dataList.appendChild(backupCard);
  }
  dataPanel.appendChild(dataList);

  styleGroupRulesHeader(dialog, lookupSeparator);
  hideMovedSeparators(dialog, lookupSeparator);
  dialog.dataset.zaoTabsMounted = "true";
  activateTab(activeInitial);
};
