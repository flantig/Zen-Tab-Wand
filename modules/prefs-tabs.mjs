// Zen Tab Wand - settings section headers, support button, and 4-tab shell.
// Organizes Sine's flat preference list into segmented tabs while keeping
// Group Rules pinned above the tab bar and never removing native nodes.

import { CONFIG, PREF_HIDDEN_CLASS, h } from "./config.mjs";

export const SEPARATOR_LABEL_SELECTOR = ".separator-label";
const PREF_DESC_CLASS = "zao-pref-description";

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
const SECTION_DESCRIPTIONS = [
  [
    SECTION_LABELS.GROUP_RULES,
    "Add groups plus URL-domain and page-title matches below; changes save instantly.",
  ],
  [
    SECTION_LABELS.SKIP_DOMAINS,
    "Hostnames in this list are never touched by the tidy click: matching tabs are ejected from any group and parked at the top of the workspace. Useful for tabs you want to always keep visible and ungrouped.",
  ],
  [
    SECTION_LABELS.BACKUP_RESTORE,
    "Export your rules, skip list, and custom icons as JSON for safekeeping, or import a previously-saved file to restore them.",
  ],
  [
    SECTION_LABELS.LOOK_AND_FEEL,
    "Tweaks to how grouped tabs render, sort, and how URL/title rules are prioritized.",
  ],
  [
    SECTION_LABELS.AI_SORTING,
    "Optional second pass after the rule engine. Two backends available: a small built-in model (fast but only handles obvious matches into existing groups) or a local Ollama daemon (much smarter, also forms new groups; requires Ollama running on your machine).",
  ],
];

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
 * Insert inline `.zao-pref-description` divs directly after matching Sine
 * separator containers. Idempotent across dialog reopen calls.
 */
export const injectSectionDescriptions = (dialog) => {
  const seps = Array.from(dialog.querySelectorAll(SEPARATOR_LABEL_SELECTOR));
  for (const [prefix, text] of SECTION_DESCRIPTIONS) {
    const sep = seps.find((lbl) => lbl.textContent.trim().startsWith(prefix));
    if (!sep) continue;
    const container = sep.closest("vbox") || sep.parentElement;
    if (container.nextElementSibling?.classList?.contains(PREF_DESC_CLASS)) continue;
    const desc = h("div");
    desc.className = PREF_DESC_CLASS;
    desc.textContent = text;
    container.parentNode.insertBefore(desc, container.nextSibling);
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

  btn.addEventListener("click", () => {
    try {
      const browserWin = Services.wm.getMostRecentWindow("navigator:browser");
      if (browserWin?.openTrustedLinkIn) {
        browserWin.openTrustedLinkIn(CONFIG.DONATE_URL, "tab");
        return;
      }
    } catch {}
    window.open(CONFIG.DONATE_URL, "_blank", "noopener,noreferrer");
  });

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
    const next = sep.nextElementSibling;
    if (next?.classList?.contains(PREF_DESC_CLASS)) {
      next.classList.add(PREF_HIDDEN_CLASS);
    }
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
  const next = groupSep.nextElementSibling;
  if (next?.classList?.contains(PREF_DESC_CLASS)) {
    next.classList.add(PREF_HIDDEN_CLASS);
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

  for (const tab of SETTINGS_TABS) {
    const btn = h("button", { class: "zao-tab-btn", text: tab.label });
    btn.type = "button";
    btn.id = `zao-tab-${tab.id}`;
    btn.dataset.zaoTab = tab.id;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-controls", `zao-panel-${tab.id}`);
    btn.addEventListener("click", () => activateTab(tab.id));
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

  wireTabKeyboard(tabBar, buttons, activateTab);

  // Anchor divider + tab bar directly beneath the pinned Group Rules editor.
  const rulesEditor = dialog.querySelector(".zao-rules-editor");
  let anchor = rulesEditor && rulesEditor.parentNode === content ? rulesEditor : null;
  if (!anchor) {
    const groupSep = lookupSeparator(dialog, SECTION_LABELS.GROUP_RULES);
    if (groupSep?.parentNode === content) {
      anchor = groupSep.nextElementSibling?.classList?.contains(PREF_DESC_CLASS)
        ? groupSep.nextElementSibling
        : groupSep;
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

  const aiTabPanel = panelById.get("ai");
  appendIfPresent(aiTabPanel, aiPanel);

  const dataPanel = panelById.get("data");
  const dataList = h("div", { class: "zao-glist" });
  if (skipEditor) {
    const skipCard = h("div", { class: "zao-gi is-stack zao-skip-card" });
    skipCard.appendChild(
      makeDataHeader(
        SECTION_LABELS.SKIP_DOMAINS,
        "Hostnames or wildcards like *.host.com ignored during tab sorting",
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
