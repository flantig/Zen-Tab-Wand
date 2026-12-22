import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CONFIG, HTML_NS, PREF_HIDDEN_CLASS, bgForName, buildGradientCss } from "../modules/config.mjs";
import { SVG_NS } from "../modules/svg-icons.mjs";
import { mountAnchoredPopover } from "../modules/color-picker.mjs";
import {
  SETTINGS_TABS,
  SECTION_LABELS,
  installSettingsTabs,
  tagSeparatorContainers,
} from "../modules/prefs-tabs.mjs";
import {
  alignSettingRows,
  installTactileSwitches,
  syncTactileSwitches,
  teardownTactileSwitches,
} from "../modules/prefs-switches.mjs";
import {
  buildAIPanel,
  teardownAIPanelObserver,
} from "../modules/prefs-ai-panel.mjs";
import {
  setupSettingsObserver,
  teardownSettingsObserver,
  updateConditionalFields,
} from "../modules/prefs-ui.mjs";
import { buildCustomIconsEditor, buildSkipDomainsEditor } from "../modules/widget.mjs";
import { installMockServices } from "./helpers/mock-prefs.mjs";
import { installStubCSS, makeAttrs, makeClassList } from "./helpers/mock-dom.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const AI_HIDDEN_PREFS = [
  CONFIG.AI_ENGINE_PREF,
  CONFIG.AI_TITLE_LEARNING_PREF,
  CONFIG.AI_EXISTING_BEHAVIOR_PREF,
  CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF,
];

const AI_OLLAMA_DRAWER_PREFS = [
  CONFIG.AI_OLLAMA_HOST_PREF,
  CONFIG.AI_OLLAMA_MODEL_PREF,
  CONFIG.AI_OLLAMA_WARMUP_PREF,
  CONFIG.AI_OLLAMA_BATCH_SIZE_PREF,
  CONFIG.AI_OLLAMA_SHARED_NAMES_LIMIT_PREF,
];

const AI_LOCAL_DRAWER_PREFS = [CONFIG.AI_LOCAL_BATCH_SIZE_PREF];

const ALL_AI_DRAWER_PREFS = [...AI_OLLAMA_DRAWER_PREFS, ...AI_LOCAL_DRAWER_PREFS];

const CHECKBOX_PREFS = new Set([
  CONFIG.MINIMAL_STYLE_PREF,
  CONFIG.STRICT_RULES_PREF,
  CONFIG.SORT_BY_RULE_ORDER_PREF,
  CONFIG.PROGRESS_FILL_BY_TABS_PREF,
  CONFIG.AI_OLLAMA_WARMUP_PREF,
]);

const DROPDOWN_PREF_SET = new Set([
  CONFIG.MATCH_MODE_PREF,
  CONFIG.GRADIENT_STYLE_PREF,
  CONFIG.PROGRESS_STYLE_PREF,
  ...AI_HIDDEN_PREFS,
]);

const prefId = (prefName) => prefName.replace(/\./g, "-");

const findPrefRow = (dialog, prefName) => dialog.querySelector(`#${prefId(prefName)}`);

const matchesSimple = (node, selector) => {
  if (!node || node.nodeType !== 1) return false;
  const tokens = selector.match(/([.#]?[\w-]+|\[[^\]]+\])/g) || [];
  if (!tokens.length) return false;
  return tokens.every((tok) => {
    if (tok.startsWith(".")) return node.classList.contains(tok.slice(1));
    if (tok.startsWith("#")) return node.id === tok.slice(1);
    if (tok.startsWith("[")) {
      const m = tok.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
      if (!m) return false;
      return m[2] === undefined ? node.hasAttribute(m[1]) : node.getAttribute(m[1]) === m[2];
    }
    return node.localName === tok.toLowerCase();
  });
};

const matchesAny = (node, selector) =>
  selector
    .split(",")
    .map((part) => part.trim())
    .some((part) => matchesSimple(node, part));

const collectMatching = (root, selector, out = []) => {
  for (const child of root.children || []) {
    if (matchesAny(child, selector)) out.push(child);
    collectMatching(child, selector, out);
  }
  return out;
};

const createHarness = (t, initialPrefs = {}, { queueChildListMutations = false } = {}) => {
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    MutationObserver: globalThis.MutationObserver,
    fetch: globalThis.fetch,
  };
  installStubCSS(t);

  const observers = [];
  let textContentWrites = [];
  const MAX_OBSERVER_WAVES = 50;

  const queueMutation = (obs, record) => {
    obs.queue.push(record);
    if (obs.scheduled) return;
    obs.scheduled = true;
    queueMicrotask(() => {
      obs.scheduled = false;
      if (!obs.active || obs.queue.length === 0 || obs.cbCalls >= MAX_OBSERVER_WAVES) return;
      const records = obs.takeRecords();
      obs.cbCalls += 1;
      obs.recordCount += records.length;
      obs.cb(records, obs);
    });
  };

  const notifyAttr = (target, attrName, oldValue) => {
    for (const obs of [...observers]) {
      if (!obs.active || obs.target !== target || !obs.opts?.attributes) continue;
      if (obs.opts.attributeFilter && !obs.opts.attributeFilter.includes(attrName)) continue;
      const record = { type: "attributes", target, attributeName: attrName, oldValue };
      if (queueChildListMutations) queueMutation(obs, record);
      else obs.cb([record], obs);
    }
  };

  const notifyChildList = (target, { addedNodes = [], removedNodes = [] } = {}) => {
    if (!queueChildListMutations) return;
    for (const obs of [...observers]) {
      if (!obs.active || !obs.opts?.childList || !obs.target) continue;
      if (obs.target === target || (obs.opts.subtree && obs.target.contains?.(target))) {
        queueMutation(obs, { type: "childList", target, addedNodes, removedNodes });
      }
    }
  };

  const makeEl = (tag) => {
    const attrs = makeAttrs();
    const classList = makeClassList();
    const listeners = new Map();
    const children = [];
    let text = "";
    const lowerTag = String(tag).toLowerCase();

    const el = {
      nodeType: 1,
      tagName: lowerTag,
      localName: lowerTag,
      children,
      parentNode: null,
      dataset: {},
      style: {
        _props: new Map(),
        setProperty(k, v) {
          this._props.set(k, String(v));
        },
        getPropertyValue(k) {
          return this._props.get(k) || "";
        },
      },
      id: "",
      type: "",
      title: "",
      value: "",
      checked: false,
      disabled: false,
      hidden: false,
      tabIndex: 0,
      autofocus: false,
      get isConnected() {
        return docEl.contains(el);
      },
      classList,
      get parentElement() {
        return el.parentNode;
      },
      get firstChild() {
        return children[0] || null;
      },
      get firstElementChild() {
        return children[0] || null;
      },
      get nextSibling() {
        if (!el.parentNode) return null;
        const idx = el.parentNode.children.indexOf(el);
        return idx >= 0 ? el.parentNode.children[idx + 1] || null : null;
      },
      get nextElementSibling() {
        return el.nextSibling;
      },
      get textContent() {
        return children.length ? children.map((c) => c.textContent || "").join("") : text;
      },
      set textContent(v) {
        const removedNodes = children.splice(0, children.length);
        for (const child of removedNodes) child.parentNode = null;
        text = String(v ?? "");
        textContentWrites.push({ el, value: text });
        const addedNodes = text ? [doc.createTextNode(text)] : [];
        notifyChildList(el, { addedNodes, removedNodes });
      },
      get className() {
        return attrs.getAttribute("class") || "";
      },
      set className(val) {
        const next = String(val || "").split(/\s+/).filter(Boolean);
        for (const c of (attrs.getAttribute("class") || "").split(/\s+/).filter(Boolean)) {
          classList.remove(c);
        }
        for (const c of next) classList.add(c);
        attrs.setAttribute("class", next.join(" "));
      },
      setAttribute(name, val) {
        const s = String(val);
        const oldValue = attrs.getAttribute(name);
        attrs.setAttribute(name, s);
        if (name === "class") el.className = s;
        else if (name === "id") el.id = s;
        else if (name === "type") el.type = s;
        else if (name === "disabled") el.disabled = true;
        notifyAttr(el, name, oldValue);
      },
      getAttribute: attrs.getAttribute,
      removeAttribute(name) {
        const oldValue = attrs.getAttribute(name);
        if (oldValue === null) return;
        attrs.removeAttribute(name);
        if (name === "disabled") el.disabled = false;
        notifyAttr(el, name, oldValue);
      },
      hasAttribute: attrs.hasAttribute,
      appendChild(child) {
        if (!child) return child;
        child.remove?.();
        child.parentNode = el;
        children.push(child);
        notifyChildList(el, { addedNodes: [child] });
        return child;
      },
      insertBefore(child, ref) {
        if (!child) return child;
        child.remove?.();
        child.parentNode = el;
        const idx = ref ? children.indexOf(ref) : -1;
        if (idx === -1) children.push(child);
        else children.splice(idx, 0, child);
        notifyChildList(el, { addedNodes: [child] });
        return child;
      },
      remove() {
        const parent = el.parentNode;
        const siblings = parent?.children;
        const pos = siblings ? siblings.indexOf(el) : -1;
        if (pos >= 0) siblings.splice(pos, 1);
        el.parentNode = null;
        if (parent && pos >= 0) notifyChildList(parent, { removedNodes: [el] });
      },
      replaceWith(node) {
        if (!el.parentNode) return;
        el.parentNode.insertBefore(node, el);
        el.remove();
      },
      replaceChildren(...nodes) {
        const removedNodes = children.splice(0, children.length);
        removedNodes.forEach((child) => {
          child.parentNode = null;
        });
        if (removedNodes.length) notifyChildList(el, { removedNodes });
        nodes.forEach((node) => el.appendChild(node));
      },
      contains: (target) => target === el || children.some((child) => child.contains?.(target)),
      matches: (sel) => matchesAny(el, sel),
      closest(sel) {
        for (let cur = el; cur; cur = cur.parentNode) {
          if (matchesAny(cur, sel)) return cur;
        }
        return null;
      },
      querySelector(sel) {
        return collectMatching(el, sel)[0] || null;
      },
      querySelectorAll(sel) {
        return collectMatching(el, sel);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent(raw) {
        const event = {
          type: raw.type,
          key: raw.key,
          target: raw.target ?? el,
          defaultPrevented: false,
          stopped: false,
          preventDefault() {
            event.defaultPrevented = true;
          },
          stopPropagation() {
            event.stopped = true;
          },
        };
        for (const fn of [...(listeners.get(raw.type) || [])]) {
          fn(event);
          if (event.stopped) break;
        }
        return event;
      },
      click() {
        el.dispatchEvent({ type: "click" });
      },
      focus() {
        doc.activeElement = el;
      },
    };
    return el;
  };

  const docEl = makeEl("html");
  const body = makeEl("body");
  docEl.appendChild(body);
  const head = makeEl("head");
  docEl.appendChild(head);

  const documentListeners = new Map();
  const doc = {
    documentElement: docEl,
    body,
    head,
    activeElement: null,
    createElement: makeEl,
    createElementNS(ns, tag) {
      assert.ok([HTML_NS, SVG_NS].includes(ns), `unexpected namespace ${ns}`);
      return makeEl(tag);
    },
    createTextNode(str) {
      return { nodeType: 3, textContent: String(str ?? ""), parentNode: null, remove() {} };
    },
    querySelector: (sel) => collectMatching(docEl, sel)[0] || null,
    querySelectorAll: (sel) => collectMatching(docEl, sel),
    addEventListener(type, listener) {
      if (!documentListeners.has(type)) documentListeners.set(type, new Set());
      documentListeners.get(type).add(listener);
    },
    removeEventListener(type, listener) {
      documentListeners.get(type)?.delete(listener);
    },
  };

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.target = null;
      this.opts = null;
      this.active = false;
      this.queue = [];
      this.scheduled = false;
      this.cbCalls = 0;
      this.recordCount = 0;
      observers.push(this);
    }
    observe(target, opts) {
      this.target = target;
      this.opts = opts;
      this.active = true;
    }
    takeRecords() {
      return this.queue.splice(0);
    }
    disconnect() {
      this.active = false;
      this.queue.length = 0;
    }
  }

  globalThis.document = doc;
  globalThis.window = { open() {}, addEventListener() {}, removeEventListener() {} };
  globalThis.MutationObserver = FakeMutationObserver;
  globalThis.fetch = async () => ({ ok: true, text: async () => "" });

  const { prefs, restore: restoreServices } = installMockServices(initialPrefs);
  globalThis.Services.wm = { getMostRecentWindow: () => null };
  const trackedObservers = [];
  const origAdd = prefs.addObserver.bind(prefs);
  const origRemove = prefs.removeObserver.bind(prefs);
  prefs.addObserver = (domain, observer) => {
    trackedObservers.push({ domain, observer });
    origAdd(domain, observer);
  };
  prefs.removeObserver = (domain, observer) => {
    const idx = trackedObservers.findIndex(
      (entry) => entry.domain === domain && entry.observer === observer,
    );
    if (idx !== -1) trackedObservers.splice(idx, 1);
    origRemove(domain, observer);
  };

  t.after(() => {
    teardownSettingsObserver();
    teardownAIPanelObserver();
    restoreServices();
    globalThis.document = saved.document;
    globalThis.window = saved.window;
    globalThis.MutationObserver = saved.MutationObserver;
    globalThis.fetch = saved.fetch;
  });

  const makeSeparator = (labelText) => {
    const box = makeEl("vbox");
    const lbl = makeEl("label");
    lbl.className = "separator-label";
    lbl.textContent = labelText;
    box.appendChild(lbl);
    return box;
  };

  const makePrefRow = (prefName, { checkboxKind = "html", label = prefName } = {}) => {
    const row = makeEl("vbox");
    row.id = prefId(prefName);
    const lbl = makeEl("label");
    lbl.className = "sineItemPreferenceLabel";
    lbl.textContent = label;
    row.appendChild(lbl);
    if (CHECKBOX_PREFS.has(prefName)) {
      const ctrl = makeEl(checkboxKind === "xul" ? "checkbox" : "input");
      if (checkboxKind === "html") ctrl.setAttribute("type", "checkbox");
      row.appendChild(ctrl);
    } else if (DROPDOWN_PREF_SET.has(prefName)) {
      row.appendChild(makeEl("select"));
    } else {
      row.appendChild(makeEl("input"));
    }
    return row;
  };

  const buildFullDialog = ({ warmupKind = "html", attach = true } = {}) => {
    const dialog = makeEl("dialog");
    dialog.className = "sineItemPreferenceDialog";
    const topBar = makeEl("div");
    topBar.className = "sineItemPreferenceDialogTopBar";
    topBar.appendChild(makeEl("h3"));
    topBar.appendChild(makeEl("button"));
    dialog.appendChild(topBar);

    const content = makeEl("div");
    content.className = "sineItemPreferenceDialogContent";
    dialog.appendChild(content);

    content.appendChild(makeSeparator(SECTION_LABELS.GROUP_RULES));
    content.appendChild(makeSeparator(SECTION_LABELS.SKIP_DOMAINS));
    content.appendChild(makeSeparator(SECTION_LABELS.BACKUP_RESTORE));
    content.appendChild(makeSeparator(SECTION_LABELS.LOOK_AND_FEEL));
    content.appendChild(makePrefRow(CONFIG.MINIMAL_STYLE_PREF, { label: "Minimal Style" }));
    content.appendChild(makePrefRow(CONFIG.GRADIENT_STYLE_PREF, { label: "Gradient Style" }));
    content.appendChild(makePrefRow(CONFIG.PROGRESS_STYLE_PREF, { label: "Progress Style" }));
    content.appendChild(makePrefRow(CONFIG.PROGRESS_COLOR_PREF, { label: "Progress Color" }));
    content.appendChild(makePrefRow(CONFIG.PROGRESS_FILL_BY_TABS_PREF, { label: "Fill by Tabs" }));
    content.appendChild(makePrefRow(CONFIG.SORT_BY_RULE_ORDER_PREF, { label: "Sort by Rule Order" }));
    content.appendChild(makePrefRow(CONFIG.STRICT_RULES_PREF, { label: "Strict Rules" }));
    content.appendChild(makePrefRow(CONFIG.MATCH_MODE_PREF, { label: "  Match Mode" }));
    content.appendChild(makeSeparator(SECTION_LABELS.AI_SORTING));
    for (const p of [...AI_HIDDEN_PREFS, ...AI_OLLAMA_DRAWER_PREFS, ...AI_LOCAL_DRAWER_PREFS]) {
      content.appendChild(
        makePrefRow(p, {
          checkboxKind: p === CONFIG.AI_OLLAMA_WARMUP_PREF ? warmupKind : "html",
          label: p,
        }),
      );
    }

    if (attach) body.appendChild(dialog);
    return { dialog, content };
  };

  const resetTextContentWrites = () => {
    textContentWrites = [];
  };
  const getTextContentWrites = () => textContentWrites;

  return {
    doc,
    body,
    prefs,
    trackedObservers,
    documentListeners,
    observers,
    makeEl,
    makeSeparator,
    makePrefRow,
    buildFullDialog,
    resetTextContentWrites,
    getTextContentWrites,
  };
};

const tabButtons = (dialog) => dialog.querySelectorAll(".zao-tab-btn");
const tabPanel = (dialog, id) => dialog.querySelector(`#zao-panel-${id}`);
const intentCard = (panel, id) =>
  panel.querySelectorAll(".zao-intent-card").find((btn) => btn.dataset.intent === id);
const segButtons = (panel, label) => {
  const group = panel
    .querySelectorAll(".zao-seg")
    .find((g) => g.getAttribute("aria-label") === label);
  return group ? group.querySelectorAll(".zao-seg-btn") : [];
};
const segBtn = (panel, label, value) =>
  segButtons(panel, label).find((btn) => btn.dataset.value === value);

describe("installSettingsTabs", () => {
  it("mounts 4 segmented tabs with zero right-side summary, roving focus, and reparented rows", (t) => {
    const { doc, makeEl, buildFullDialog } = createHarness(t);
    const { dialog, content } = buildFullDialog();

    const rulesEditor = makeEl("div");
    rulesEditor.className = "zao-rules-editor";
    content.insertBefore(rulesEditor, content.children[1]);

    const skipEditor = makeEl("div");
    skipEditor.className = "zao-skip-editor";
    const customIconsEditor = makeEl("div");
    customIconsEditor.className = "zao-custom-icons-editor";
    const backupSection = makeEl("div");
    backupSection.className = "zao-backup-section";
    const aiPanel = makeEl("div");
    aiPanel.className = "zao-ai-panel";

    const minimalRow = findPrefRow(dialog, CONFIG.MINIMAL_STYLE_PREF);
    const strictRow = findPrefRow(dialog, CONFIG.STRICT_RULES_PREF);
    const matchModeRow = findPrefRow(dialog, CONFIG.MATCH_MODE_PREF);

    tagSeparatorContainers(dialog);
    installSettingsTabs(dialog, {
      aiPanel,
      customIconsEditor,
      skipEditor,
      backupSection,
      findPrefRow,
    });

    assert.equal(dialog.dataset.zaoTabsMounted, "true");

    const tabBar = dialog.querySelector(".zao-tab-bar");
    assert.equal(tabBar.getAttribute("role"), "tablist");
    assert.equal(tabBar.children.length, 4);
    const btns = tabButtons(dialog);
    assert.deepEqual(
      btns.map((b) => b.id),
      ["zao-tab-appearance", "zao-tab-rules", "zao-tab-ai", "zao-tab-data"],
    );
    assert.deepEqual(
      btns.map((b) => b.textContent),
      SETTINGS_TABS.map((tab) => tab.label),
    );

    // Group Rules stays pinned above the tab bar and visible across all tabs.
    const rulesIdx = content.children.indexOf(rulesEditor);
    const tabBarIdx = content.children.indexOf(tabBar);
    assert.ok(rulesIdx >= 0 && rulesIdx < tabBarIdx);

    const groupSep = dialog
      .querySelectorAll(".separator-label")
      .find((el) => el.textContent.trim().startsWith(SECTION_LABELS.GROUP_RULES))
      .closest("vbox");
    assert.equal(groupSep.classList.contains("zao-rules-section-bar"), true);
    assert.ok(groupSep.querySelector(".zao-section-meta"));

    // Orphan separators are hidden via class, never removed.
    for (const prefix of [
      SECTION_LABELS.SKIP_DOMAINS,
      SECTION_LABELS.BACKUP_RESTORE,
      SECTION_LABELS.LOOK_AND_FEEL,
      SECTION_LABELS.AI_SORTING,
    ]) {
      const lbl = dialog
        .querySelectorAll(".separator-label")
        .find((el) => el.textContent.trim().startsWith(prefix));
      assert.ok(lbl, `separator "${prefix}" remains in DOM`);
      const sep = lbl.closest("vbox");
      assert.equal(sep.classList.contains(PREF_HIDDEN_CLASS), true);
    }

    // Existing rows and widgets are reparented inside grouped card stacks (identity preserved, not cloned).
    assert.equal(tabPanel(dialog, "appearance").contains(minimalRow), true);
    assert.equal(tabPanel(dialog, "appearance").contains(customIconsEditor), true);
    assert.equal(tabPanel(dialog, "rules").contains(strictRow), true);
    assert.equal(tabPanel(dialog, "rules").contains(matchModeRow), true);
    assert.equal(tabPanel(dialog, "ai").contains(aiPanel), true);
    assert.equal(tabPanel(dialog, "data").contains(skipEditor), true);
    assert.equal(tabPanel(dialog, "data").contains(backupSection), true);
    assert.ok(dialog.querySelector(".zao-rules-divider"));
    assert.equal(tabPanel(dialog, "appearance").querySelectorAll(".zao-ghead").length, 2);

    // Initial active tab is appearance.
    assert.equal(btns[0].getAttribute("aria-selected"), "true");
    assert.equal(btns[0].tabIndex, 0);
    assert.equal(tabPanel(dialog, "appearance").hidden, false);
    assert.equal(tabPanel(dialog, "rules").hidden, true);
    assert.equal(tabPanel(dialog, "ai").hidden, true);
    assert.equal(tabPanel(dialog, "data").hidden, true);

    // Roving tabindex: ArrowRight, ArrowLeft wrap, End, Home.
    btns[0].focus();
    tabBar.dispatchEvent({ type: "keydown", key: "ArrowRight" });
    assert.equal(doc.activeElement, btns[1]);
    assert.equal(btns[1].getAttribute("aria-selected"), "true");
    assert.equal(btns[0].tabIndex, -1);
    assert.equal(tabPanel(dialog, "rules").hidden, false);
    assert.equal(tabPanel(dialog, "appearance").hidden, true);

    tabBar.dispatchEvent({ type: "keydown", key: "End" });
    assert.equal(doc.activeElement, btns[3]);
    assert.equal(tabPanel(dialog, "data").hidden, false);
    assert.equal(rulesEditor.hidden, false);

    tabBar.dispatchEvent({ type: "keydown", key: "ArrowRight" });
    assert.equal(doc.activeElement, btns[0]);
    assert.equal(tabPanel(dialog, "appearance").hidden, false);

    tabBar.dispatchEvent({ type: "keydown", key: "ArrowLeft" });
    assert.equal(doc.activeElement, btns[3]);
    assert.equal(tabPanel(dialog, "data").hidden, false);

    tabBar.dispatchEvent({ type: "keydown", key: "Home" });
    assert.equal(doc.activeElement, btns[0]);
    assert.equal(tabPanel(dialog, "appearance").hidden, false);
  });
});

describe("installTactileSwitches & teardownTactileSwitches", () => {
  it("upgrades HTML and XUL checkboxes idempotently and disconnects observers on teardown", (t) => {
    const { buildFullDialog } = createHarness(t);
    const { dialog } = buildFullDialog({ warmupKind: "xul" });

    alignSettingRows(dialog, findPrefRow);
    installTactileSwitches(dialog);

    // HTML checkbox receives .zao-sw-input directly without extra button.
    const minimalRow = findPrefRow(dialog, CONFIG.MINIMAL_STYLE_PREF);
    const minimalInput = minimalRow.querySelector("input");
    assert.equal(minimalInput.classList.contains("zao-sw-input"), true);
    assert.equal(minimalRow.querySelector(".zao-sw-btn"), null);

    // XUL checkbox hides off-screen and adds a synced sibling role="switch" button.
    const warmupRow = findPrefRow(dialog, CONFIG.AI_OLLAMA_WARMUP_PREF);
    const xulBox = warmupRow.querySelector("checkbox");
    const swBtn = warmupRow.querySelector(".zao-sw-btn");
    assert.ok(swBtn);
    assert.equal(xulBox.classList.contains("zao-native-sw-hidden"), true);
    assert.equal(xulBox.getAttribute("aria-hidden"), "true");
    assert.equal(xulBox.tabIndex, -1);
    assert.equal(swBtn.getAttribute("role"), "switch");
    assert.equal(swBtn.getAttribute("aria-label"), CONFIG.AI_OLLAMA_WARMUP_PREF);
    assert.equal(swBtn.getAttribute("aria-checked"), "false");

    // Clicking the switch button forwards to native XUL checkbox click.
    let nativeClicks = 0;
    xulBox.addEventListener("click", () => {
      nativeClicks += 1;
      xulBox.setAttribute("checked", "true");
    });
    swBtn.click();
    assert.equal(nativeClicks, 1);
    assert.equal(swBtn.getAttribute("aria-checked"), "true");

    // External MutationObserver update syncs checked and disabled state.
    xulBox.setAttribute("disabled", "true");
    assert.equal(swBtn.disabled, true);
    swBtn.click();
    assert.equal(nativeClicks, 1);

    xulBox.removeAttribute("disabled");
    xulBox.removeAttribute("checked");
    assert.equal(swBtn.disabled, false);
    assert.equal(swBtn.getAttribute("aria-checked"), "false");

    // Re-running installTactileSwitches is idempotent.
    installTactileSwitches(dialog);
    assert.equal(warmupRow.querySelectorAll(".zao-sw-btn").length, 1);

    // syncTactileSwitches re-syncs without replacing nodes.
    xulBox.checked = true;
    syncTactileSwitches(dialog);
    assert.equal(swBtn.getAttribute("aria-checked"), "true");

    // Teardown disconnects and clears the row observer.
    const obs = warmupRow._zaoSwObserver;
    assert.ok(obs && obs.active);
    teardownTactileSwitches(dialog);
    assert.equal(obs.active, false);
    assert.equal(warmupRow._zaoSwObserver, null);
  });
});

describe("buildAIPanel (Proposal B)", () => {
  it("writes canonical 'off', reparents 6 drawer rows, and hides only the 4 mode/engine rows", (t) => {
    const { prefs, trackedObservers, buildFullDialog } = createHarness(t, {
      [CONFIG.AI_ENGINE_PREF]: "ollama",
      [CONFIG.AI_OLLAMA_MODEL_PREF]: "llama3.2:3b",
      [CONFIG.AI_OLLAMA_WARMUP_PREF]: true,
      [CONFIG.AI_LOCAL_BATCH_SIZE_PREF]: 18,
    });
    const { dialog } = buildFullDialog();
    const originalRows = new Map(
      [...AI_HIDDEN_PREFS, ...ALL_AI_DRAWER_PREFS].map((p) => [p, findPrefRow(dialog, p)]),
    );

    const panel = buildAIPanel(dialog, { findPrefRow });
    dialog.querySelector(".sineItemPreferenceDialogContent").appendChild(panel);

    // Drawer reparents the connection/performance rows without cloning.
    const drawer = panel.querySelector(".zao-ai-drawer");
    const drawerBody = drawer.querySelector(".zao-ai-drawer-body");
    // The 6 pref rows plus the tip note.
    assert.equal(drawerBody.children.length, ALL_AI_DRAWER_PREFS.length + 1);
    for (const p of ALL_AI_DRAWER_PREFS) {
      assert.equal(drawerBody.children.includes(originalRows.get(p)), true);
    }

    // .zao-hidden-native-prefs contains ONLY the 4 mode/engine rows.
    const hiddenWrap = panel.querySelector(".zao-hidden-native-prefs");
    assert.equal(hiddenWrap.children.length, 4);
    for (const p of AI_HIDDEN_PREFS) {
      assert.equal(hiddenWrap.children.includes(originalRows.get(p)), true);
    }

    // Ollama drawer summary and row visibility.
    assert.equal(drawer.hidden, false);
    assert.equal(drawer.querySelector(".zao-ai-drawer-title").textContent, "Connection & model");
    assert.equal(drawer.querySelector(".zao-ai-drawer-meta").textContent, "llama3.2:3b \u00b7 Keep warm");
    for (const p of AI_OLLAMA_DRAWER_PREFS) {
      assert.equal(originalRows.get(p).classList.contains(PREF_HIDDEN_CLASS), false);
    }
    assert.equal(originalRows.get(CONFIG.AI_LOCAL_BATCH_SIZE_PREF).classList.contains(PREF_HIDDEN_CLASS), true);

    // Switching to Built-in AI flips drawer to Performance and swaps visible rows.
    segBtn(panel, "AI engine", "local").click();
    assert.equal(prefs.getStringPref(CONFIG.AI_ENGINE_PREF), "local");
    assert.equal(drawer.hidden, false);
    assert.equal(drawer.querySelector(".zao-ai-drawer-title").textContent, "Performance");
    assert.equal(drawer.querySelector(".zao-ai-drawer-meta").textContent, "Batch 18 (>75 tabs)");
    for (const p of AI_OLLAMA_DRAWER_PREFS) {
      assert.equal(originalRows.get(p).classList.contains(PREF_HIDDEN_CLASS), true);
    }
    assert.equal(originalRows.get(CONFIG.AI_LOCAL_BATCH_SIZE_PREF).classList.contains(PREF_HIDDEN_CLASS), false);

    // Clicking Off writes canonical "off" (never "") and hides active controls + drawer.
    segBtn(panel, "AI engine", "off").click();
    assert.equal(prefs.getStringPref(CONFIG.AI_ENGINE_PREF), "off");
    assert.notEqual(prefs.getStringPref(CONFIG.AI_ENGINE_PREF), "");
    assert.equal(panel.querySelector(".zao-ai-off-panel").hidden, false);
    assert.equal(panel.querySelector(".zao-ai-active").hidden, true);
    assert.equal(drawer.hidden, true);
    assert.equal(panel.querySelector(".zao-wand-summary").getAttribute("role"), "status");
    assert.match(panel.querySelector(".zao-wand-text").textContent, /Saved Group Rules sort matching tabs instantly/);

    // Teardown removes all AI panel pref observers cleanly.
    assert.ok(trackedObservers.length > 0);
    teardownAIPanelObserver();
    assert.equal(trackedObservers.length, 0);
  });

  it("shows Brainstorm and workload warnings only for eligible Ollama settings", async (t) => {
    const { prefs, buildFullDialog } = createHarness(t, {
      [CONFIG.AI_ENGINE_PREF]: "ollama",
      [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "brainstorm",
      [CONFIG.AI_OLLAMA_MODEL_PREF]: "thinker",
      [CONFIG.SKIP_DOMAINS_PREF]: JSON.stringify(["skip.test"]),
    });
    const { dialog } = buildFullDialog();
    const fakeTabs = Array.from({ length: 101 }, (_, index) => ({
      tagName: "tab",
      isConnected: true,
      linkedBrowser: { currentURI: { spec: index === 100 ? "https://skip.test" : "https://include.test" } },
      getAttribute: (name) => name === "zen-workspace-id" ? "ws-a" : "Example",
      hasAttribute: () => false,
    }));
    dialog.ownerGlobal = {
      gBrowser: { tabs: fakeTabs },
      gZenWorkspaces: { activeWorkspace: "ws-a" },
    };

    const originalFetch = globalThis.fetch;
    const checkedModels = [];
    globalThis.fetch = async (url, opts) => {
      assert.match(url, /\/api\/show$/);
      const { model } = JSON.parse(opts.body);
      checkedModels.push(model);
      if (model === "unreachable") throw new Error("offline");
      return { ok: true, json: async () => ({ capabilities: model === "thinker" ? ["thinking"] : [] }) };
    };
    t.after(() => { globalThis.fetch = originalFetch; });

    const panel = buildAIPanel(dialog, { findPrefRow });
    dialog.querySelector(".sineItemPreferenceDialogContent").appendChild(panel);
    t.after(() => panel._zaoDispose());
    const brainstorm = intentCard(panel, "brainstorm");
    const custom = intentCard(panel, "custom");
    const timing = panel.querySelector(".zao-wand-timing");
    const thinking = panel.querySelector(".zao-wand-thinking");
    await new Promise((done) => setImmediate(done));
    assert.deepEqual(checkedModels, ["thinker"]);
    assert.equal(brainstorm.hidden, false);
    assert.equal(brainstorm.getAttribute("aria-checked"), "true");
    assert.equal(brainstorm.querySelector(".zao-ic").getAttribute("aria-hidden"), "true");
    assert.match(thinking.textContent, /This model supports Thinking/);
    assert.equal(timing.hidden, true);

    prefs.setStringPref(CONFIG.SKIP_DOMAINS_PREF, "[]");
    assert.equal(timing.hidden, false);
    assert.deepEqual(checkedModels, ["thinker"]);
    prefs.setStringPref(CONFIG.AI_OLLAMA_MODEL_PREF, "unsupported");
    await new Promise((done) => setImmediate(done));
    assert.match(thinking.textContent, /does not support Thinking/);
    prefs.setStringPref(CONFIG.AI_OLLAMA_MODEL_PREF, "unreachable");
    await new Promise((done) => setImmediate(done));
    assert.equal(thinking.hidden, true);
    assert.equal(thinking.textContent, "");
    prefs.setStringPref(CONFIG.SKIP_DOMAINS_PREF, "[]");
    assert.equal(thinking.hidden, true);
    prefs.setStringPref(CONFIG.AI_OLLAMA_MODEL_PREF, "thinker");
    await new Promise((done) => setImmediate(done));
    assert.equal(thinking.hidden, false);
    assert.match(thinking.textContent, /This model supports Thinking/);

    const tip = panel.querySelector(".zao-ai-drawer-tip");
    const drawerBody = panel.querySelector(".zao-ai-drawer-body");
    assert.equal(drawerBody.children[drawerBody.children.length - 1], tip);
    const link = tip.querySelector(".zao-warning-link");
    assert.equal(link.textContent, "LLM settings guide");
    assert.equal(link.href, "https://pelicanhouse.cc/zen-tab-wand/manual/llm-settings");
    assert.equal(link.target, "_blank");
    const opened = [];
    const { wm } = globalThis.Services;
    globalThis.Services.wm = { getMostRecentWindow: () => ({ openTrustedLinkIn: (...args) => opened.push(args) }) };
    assert.equal(link.dispatchEvent({ type: "click" }).defaultPrevented, true);
    globalThis.Services.wm = wm;
    assert.deepEqual(opened, [[link.href, "tab"]]);
    assert.equal(tip.classList.contains(PREF_HIDDEN_CLASS), false);

    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "local");
    assert.equal(brainstorm.hidden, true);
    assert.equal(tip.classList.contains(PREF_HIDDEN_CLASS), true);
    assert.equal(timing.hidden, true);
    assert.equal(thinking.hidden, true);
    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "ollama");
    assert.equal(brainstorm.getAttribute("aria-checked"), "true");

    const grid = panel.querySelector(".zao-intent-grid");
    custom.click();
    grid.dispatchEvent({ type: "keydown", key: "ArrowLeft", target: custom });
    assert.equal(brainstorm.getAttribute("aria-checked"), "true");
    custom.click();
    assert.equal(custom.getAttribute("aria-checked"), "true");
    assert.equal(prefs.getStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF), "auto-add");
    const both = panel.querySelector('[aria-label="Thinking"]')
      .querySelectorAll("button").find((button) => button.textContent === "Both");
    both.click();
    panel._zaoRefresh({ reopened: true });
    assert.equal(custom.getAttribute("aria-checked"), "true");
    assert.equal(both.getAttribute("aria-pressed"), "true");
    assert.equal(thinking.hidden, false);
    intentCard(panel, "review-learn").click();
    assert.equal(thinking.hidden, true);
    assert.equal(prefs.getStringPref(CONFIG.AI_OLLAMA_CUSTOM_THINKING_PREF), "reconcile");
    assert.equal(prefs.getStringPref(CONFIG.AI_OLLAMA_CUSTOM_ACTIVE_PREF), "");

    custom.click();
    const names = panel.querySelector('[aria-label="Group names"]').querySelectorAll("button");
    const [perBatch, shared] = names;
    assert.deepEqual(names.map((button) => button.textContent), ["Per batch", "Shared"]);
    assert.equal(perBatch.getAttribute("aria-pressed"), "true");
    panel.querySelector('[aria-label="Thinking"]').querySelectorAll("button")[0].click();
    shared.click();
    panel._zaoRefresh({ reopened: true });
    assert.equal(shared.getAttribute("aria-pressed"), "true");
    assert.equal(custom.getAttribute("aria-checked"), "true");
    assert.equal(prefs.getStringPref(CONFIG.AI_OLLAMA_CUSTOM_ACTIVE_PREF), "custom");
    intentCard(panel, "review-learn").click();
    assert.equal(prefs.getStringPref(CONFIG.AI_OLLAMA_CUSTOM_ACTIVE_PREF), "");
    custom.click();
    assert.equal(prefs.getStringPref(CONFIG.AI_OLLAMA_CUSTOM_ACTIVE_PREF), "custom");
    perBatch.click();
    assert.equal(prefs.getStringPref(CONFIG.AI_OLLAMA_CUSTOM_ACTIVE_PREF), "");
  });

  it("round-trips intent cards with zero mid-write Custom flicker and remembers Custom sub-state", (t) => {
    const { prefs, buildFullDialog } = createHarness(t, {
      [CONFIG.AI_ENGINE_PREF]: "ollama",
      [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "auto-add",
      [CONFIG.AI_EXISTING_BEHAVIOR_PREF]: "always-add",
      [CONFIG.AI_TITLE_LEARNING_PREF]: "review-save-simple",
    });
    const { dialog } = buildFullDialog();
    const panel = buildAIPanel(dialog, { findPrefRow });
    dialog.querySelector(".sineItemPreferenceDialogContent").appendChild(panel);

    const wandText = panel.querySelector(".zao-wand-text");
    const wandNote = panel.querySelector(".zao-wand-note");
    const titleBlock = panel
      .querySelectorAll(".zao-ai-block")
      .find((b) => b.querySelector(".zao-ai-heading")?.textContent === "Suggest title keywords");
    const titleCaption = titleBlock.querySelector(".zao-ai-caption");

    assert.equal(intentCard(panel, "review-learn").getAttribute("aria-checked"), "true");
    assert.equal(titleBlock.hidden, false);
    assert.match(wandText.textContent, /It also suggests title keywords from tab titles\./);
    assert.equal(wandNote.hidden, true);

    // Guard check: switching Review & Learn -> Sort Once writes 2 prefs without flickering Custom.
    let midWriteCustomChecked = null;
    const origSetString = prefs.setStringPref.bind(prefs);
    prefs.setStringPref = (k, v) => {
      origSetString(k, v);
      if (k === CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF && v === "transient") {
        midWriteCustomChecked = intentCard(panel, "custom").getAttribute("aria-checked");
      }
    };
    intentCard(panel, "sort-once").click();
    prefs.setStringPref = origSetString;

    assert.equal(midWriteCustomChecked, "false");
    assert.equal(prefs.getStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF), "transient");
    assert.equal(prefs.getStringPref(CONFIG.AI_EXISTING_BEHAVIOR_PREF), "transient");
    assert.equal(intentCard(panel, "sort-once").getAttribute("aria-checked"), "true");
    // Title learning pauses in transient+transient without mutating the stored pref.
    assert.equal(prefs.getStringPref(CONFIG.AI_TITLE_LEARNING_PREF), "review-save-simple");
    assert.equal(titleBlock.classList.contains("is-disabled"), true);
    assert.equal(titleCaption.classList.contains("is-note"), true);
    assert.equal(segBtn(panel, "Suggest title keywords", "off").disabled, true);
    assert.equal(wandNote.hidden, false);
    assert.match(wandNote.textContent, /^Note: Not used in Sort once mode/);

    // Auto-Tidy preview switch toggles identify-only <-> fresh-categories.
    intentCard(panel, "fresh-rebuild").click();
    assert.equal(prefs.getStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF), "identify-only");
    const previewSwitch = panel.querySelector(".zao-sw-btn");
    assert.equal(previewSwitch.getAttribute("aria-checked"), "true");
    previewSwitch.click();
    assert.equal(prefs.getStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF), "fresh-categories");
    assert.equal(previewSwitch.getAttribute("aria-checked"), "false");
    assert.match(wandText.textContent, /immediately re-sorts all eligible tabs/);

    // Custom card stays selected via customForced; remembers lastRebuildPreview & lastUnmatchedAction.
    intentCard(panel, "custom").click();
    assert.equal(intentCard(panel, "custom").getAttribute("aria-checked"), "true");
    // Switch scope to unmatched -> restores lastUnmatchedAction ("transient").
    segBtn(panel, "What AI organizes", "unmatched").click();
    assert.equal(prefs.getStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF), "transient");
    // Pick "prompt": dims+disables Existing matches and pauses title learning without mutating prefs.
    segBtn(panel, "New groups", "prompt").click();
    assert.equal(prefs.getStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF), "prompt");
    const existingRow = panel
      .querySelectorAll(".zao-inline-sub-row")
      .find((r) => r.querySelector(".zao-inline-sub-label")?.textContent === "Existing matches");
    assert.equal(existingRow.classList.contains("is-disabled"), true);
    assert.equal(segBtn(panel, "Existing matches", "always-add").disabled, true);
    assert.equal(prefs.getStringPref(CONFIG.AI_EXISTING_BEHAVIOR_PREF), "transient");
    assert.equal(titleCaption.classList.contains("is-note"), true);
    assert.match(titleCaption.textContent, /Zen.s group editor/);
    assert.equal(prefs.getStringPref(CONFIG.AI_TITLE_LEARNING_PREF), "review-save-simple");

    // A saved Off choice has nothing to pause, so it keeps its normal caption instead of a mode note.
    prefs.setStringPref(CONFIG.AI_TITLE_LEARNING_PREF, "off");
    assert.equal(titleCaption.classList.contains("is-note"), false);
    assert.doesNotMatch(titleCaption.textContent, /Not used in/);
    prefs.setStringPref(CONFIG.AI_TITLE_LEARNING_PREF, "review-save-simple");
    assert.equal(titleCaption.classList.contains("is-note"), true);

    // Scope toggle to rebuild remembers lastRebuildPreview === false ("fresh-categories").
    segBtn(panel, "What AI organizes", "rebuild").click();
    assert.equal(prefs.getStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF), "fresh-categories");
    // Scope toggle back to unmatched restores lastUnmatchedAction ("prompt").
    segBtn(panel, "What AI organizes", "unmatched").click();
    assert.equal(prefs.getStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF), "prompt");

    // Non-Custom click resets customForced.
    intentCard(panel, "review-learn").click();
    assert.equal(intentCard(panel, "review-learn").getAttribute("aria-checked"), "true");
    assert.equal(prefs.getStringPref(CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF), "auto-add");
    assert.equal(prefs.getStringPref(CONFIG.AI_EXISTING_BEHAVIOR_PREF), "always-add");

    // customForced also resets on _zaoRefresh({ reopened: true }).
    intentCard(panel, "custom").click();
    assert.equal(intentCard(panel, "custom").getAttribute("aria-checked"), "true");
    panel._zaoRefresh({ reopened: true });
    assert.equal(intentCard(panel, "review-learn").getAttribute("aria-checked"), "true");

    // Local engine hides "Zen edit dialog" ("prompt") option and title learning block.
    segBtn(panel, "AI engine", "local").click();
    intentCard(panel, "custom").click();
    assert.equal(segBtn(panel, "New groups", "prompt").hidden, true);
    assert.equal(titleBlock.hidden, true);
  });
});

const TABBED_DIALOG_PREFS = {
  [CONFIG.AI_ENGINE_PREF]: "ollama",
  [CONFIG.AI_NEW_GROUP_BEHAVIOR_PREF]: "auto-add",
  [CONFIG.AI_EXISTING_BEHAVIOR_PREF]: "always-add",
  [CONFIG.GRADIENT_STYLE_PREF]: "none",
  [CONFIG.GRADIENT_STYLE_MIGRATED_PREF]: true,
  [CONFIG.LOCAL_ACKNOWLEDGED_PREF]: true,
  [CONFIG.OLLAMA_ACKNOWLEDGED_PREF]: true,
  [CONFIG.RULES_PREF]: JSON.stringify([{ name: "Dev", color: "blue", domains: ["github.com"] }]),
  [CONFIG.SKIP_DOMAINS_PREF]: JSON.stringify(["localhost"]),
};

describe("Single visibility owner, dual reopen hooks & teardown", () => {
  it("guards updateConditionalFields when tabbed, refreshes after reopen and observer restart, and leaks no observers", (t) => {
    const { prefs, trackedObservers, buildFullDialog } = createHarness(t, TABBED_DIALOG_PREFS);
    const { dialog } = buildFullDialog({ warmupKind: "xul" });

    setupSettingsObserver();

    assert.equal(dialog.dataset.zaoTabsMounted, "true");
    const panel = dialog.querySelector(".zao-ai-panel");
    const hostRow = findPrefRow(dialog, CONFIG.AI_OLLAMA_HOST_PREF);
    const batchRow = findPrefRow(dialog, CONFIG.AI_LOCAL_BATCH_SIZE_PREF);
    assert.equal(hostRow.classList.contains(PREF_HIDDEN_CLASS), false);
    assert.equal(batchRow.classList.contains(PREF_HIDDEN_CLASS), true);

    // Calling updateConditionalFields while tabbed returns early without touching reparented rows.
    hostRow.classList.add(PREF_HIDDEN_CLASS);
    batchRow.classList.remove(PREF_HIDDEN_CLASS);
    updateConditionalFields(dialog);
    assert.equal(hostRow.classList.contains(PREF_HIDDEN_CLASS), true);
    assert.equal(batchRow.classList.contains(PREF_HIDDEN_CLASS), false);

    // Restore via panel refresh and verify engine change is still owned by prefs-ai-panel.mjs.
    panel._zaoRefresh();
    assert.equal(hostRow.classList.contains(PREF_HIDDEN_CLASS), false);
    assert.equal(batchRow.classList.contains(PREF_HIDDEN_CLASS), true);

    // A connected dialog refreshes on its open attribute change.
    intentCard(panel, "custom").click();
    assert.equal(intentCard(panel, "custom").getAttribute("aria-checked"), "true");
    prefs.setStringPref(CONFIG.SKIP_DOMAINS_PREF, JSON.stringify(["localhost", "example.com"]));
    dialog.setAttribute("open", "");
    assert.equal(intentCard(panel, "review-learn").getAttribute("aria-checked"), "true");
    assert.match(
      dialog.querySelector(".zao-backup-summary").textContent,
      /2 skipped sites/,
    );
    assert.equal(dialog.querySelectorAll(".zao-tab-bar").length, 1);

    // Teardown leaves zero leaked pref observers on Services.prefs.
    assert.ok(trackedObservers.length > 0);
    teardownSettingsObserver();
    assert.equal(trackedObservers.length, 0);

    // Restarting the settings observer reattaches to existing dialog DOM.
    intentCard(panel, "custom").click();
    assert.equal(intentCard(panel, "custom").getAttribute("aria-checked"), "true");
    prefs.setStringPref(CONFIG.SKIP_DOMAINS_PREF, JSON.stringify([]));
    setupSettingsObserver();
    assert.equal(intentCard(panel, "review-learn").getAttribute("aria-checked"), "true");
    assert.match(
      dialog.querySelector(".zao-backup-summary").textContent,
      /0 skipped sites/,
    );
    assert.equal(dialog.querySelectorAll(".zao-tab-bar").length, 1);
  });

  it("re-syncs visible custom dropdowns and rule swatches when prefs change before reopen", (t) => {
    const modeDefault = "url-then-title"; // dupe:allow match-mode contract string under test
    const modeTitle = "title-only"; // dupe:allow match-mode contract string under test
    const { prefs, trackedObservers, buildFullDialog } = createHarness(t, {
      [CONFIG.MATCH_MODE_PREF]: modeDefault,
      [CONFIG.GRADIENT_STYLE_PREF]: "none",
      [CONFIG.MINIMAL_STYLE_PREF]: false,
      [CONFIG.GRADIENT_STYLE_MIGRATED_PREF]: true,
      [CONFIG.RULES_PREF]: JSON.stringify([
        { name: "Dev", color: "blue", color2: "purple", domains: ["github.com"] },
      ]),
    });
    const { dialog } = buildFullDialog();

    setupSettingsObserver();

    const matchBtn = findPrefRow(dialog, CONFIG.MATCH_MODE_PREF).querySelector(
      ".zao-custom-dropdown-button",
    );
    const gradBtn = findPrefRow(dialog, CONFIG.GRADIENT_STYLE_PREF).querySelector(
      ".zao-custom-dropdown-button",
    );
    const rulesEditor = dialog.querySelector(".zao-rules-editor");
    const swatch = rulesEditor.querySelector(".zao-swatch");
    assert.equal(matchBtn.dataset.value, modeDefault);
    assert.equal(gradBtn.dataset.value, "none");
    assert.equal(swatch.style.background, bgForName("blue"));

    // Simulate external pref writes that bypassed live pref observers while the dialog was closed.
    for (const { domain, observer } of [...trackedObservers]) {
      prefs.removeObserver(domain, observer);
    }
    prefs.setStringPref(CONFIG.MATCH_MODE_PREF, modeTitle);
    prefs.setStringPref(CONFIG.GRADIENT_STYLE_PREF, "radial");
    prefs.setBoolPref(CONFIG.MINIMAL_STYLE_PREF, true);

    // Reopening the dialog via [open] attribute refreshes dropdowns and rule swatches.
    let syncSwatchesCalls = 0;
    const origSync = rulesEditor._zaoSyncSwatches;
    rulesEditor._zaoSyncSwatches = () => {
      syncSwatchesCalls += 1;
      origSync();
    };
    dialog.setAttribute("open", "");

    assert.equal(matchBtn.dataset.value, modeTitle);
    assert.equal(matchBtn.textContent, "Title only");
    assert.equal(gradBtn.dataset.value, "radial");
    assert.equal(gradBtn.textContent, "Radial");
    assert.equal(syncSwatchesCalls, 1);
    assert.equal(
      swatch.style.background,
      buildGradientCss([bgForName("blue"), bgForName("purple")], "radial"),
    );
  });

  const flushMutations = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  };

  it("releases detached dialog subscriptions and restores live updates on reinsertion", async (t) => {
    const { body, prefs, documentListeners, trackedObservers, buildFullDialog } =
      createHarness(t, TABBED_DIALOG_PREFS, { queueChildListMutations: true });
    const { dialog } = buildFullDialog({ warmupKind: "xul" });
    setupSettingsObserver();
    await flushMutations();

    const panel = dialog.querySelector(".zao-ai-panel");
    const hostRow = findPrefRow(dialog, CONFIG.AI_OLLAMA_HOST_PREF);
    const warmupRow = findPrefRow(dialog, CONFIG.AI_OLLAMA_WARMUP_PREF);
    const checkbox = warmupRow.querySelector("checkbox");
    const switchButton = warmupRow.querySelector(".zao-sw-btn");
    const rulesEditor = dialog.querySelector(".zao-rules-editor");
    const skip = dialog.querySelector(".zao-skip-editor");
    const expectEditors = (name, domain) => {
      assert.equal(rulesEditor.querySelector(".zao-group-name").value, name);
      assert.equal(skip.querySelector(".zao-pill").firstElementChild.textContent, domain);
    };
    const writeEditors = (name, domain) => {
      prefs.setStringPref(CONFIG.RULES_PREF, JSON.stringify([{ name, domains: [domain] }]));
      prefs.setStringPref(CONFIG.SKIP_DOMAINS_PREF, JSON.stringify([domain]));
    };

    rulesEditor.querySelector(".zao-remove-row").click();
    assert.ok(rulesEditor.querySelector(".zao-remove-confirm"));
    assert.equal(documentListeners.get("click").size, 2);
    assert.equal(documentListeners.get("keydown").size, 1);
    const previousOpenWatcher = dialog._zaoOpenWatcher;
    const previousSwitchObserver = warmupRow._zaoSwObserver;

    dialog.remove();
    await flushMutations();
    assert.equal(trackedObservers.length, 0);
    assert.equal(previousOpenWatcher.active, false);
    assert.equal(previousSwitchObserver.active, false);
    assert.equal(documentListeners.get("keydown").size, 0);
    assert.equal(documentListeners.get("click").size, 1);
    assert.equal(rulesEditor.querySelector(".zao-remove-confirm"), null);

    writeEditors("Offline", "offline.example");
    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "off");
    checkbox.setAttribute("checked", "true");
    expectEditors("Dev", "localhost");
    assert.equal(hostRow.classList.contains(PREF_HIDDEN_CLASS), false);
    assert.equal(switchButton.getAttribute("aria-checked"), "false");

    body.appendChild(dialog);
    await flushMutations();
    assert.equal(dialog.querySelector(".zao-ai-panel"), panel);
    assert.equal(warmupRow.querySelector(".zao-sw-btn"), switchButton);
    expectEditors("Offline", "offline.example");
    assert.equal(hostRow.classList.contains(PREF_HIDDEN_CLASS), true);
    assert.equal(switchButton.getAttribute("aria-checked"), "true");

    writeEditors("Live", "live.example");
    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "ollama");
    checkbox.removeAttribute("checked");
    await flushMutations();
    expectEditors("Live", "live.example");
    assert.equal(hostRow.classList.contains(PREF_HIDDEN_CLASS), false);
    assert.equal(switchButton.getAttribute("aria-checked"), "false");

    teardownSettingsObserver();
    assert.equal(documentListeners.get("click").size, 0);
    assert.equal(trackedObservers.length, 0);
  });

  it("leaves the newer dialog subscribed when the older dialog detaches", async (t) => {
    const { prefs, trackedObservers, buildFullDialog } =
      createHarness(t, TABBED_DIALOG_PREFS, { queueChildListMutations: true });
    const { dialog: older } = buildFullDialog();
    setupSettingsObserver();
    const { dialog: newer } = buildFullDialog();
    await flushMutations();
    const editorSubscriptions = () => trackedObservers.filter(({ domain }) =>
      [CONFIG.RULES_PREF, CONFIG.SKIP_DOMAINS_PREF].includes(domain));
    const newerSubscriptions = editorSubscriptions();
    assert.equal(newerSubscriptions.length, 3);

    older.remove();
    await flushMutations();
    assert.deepEqual(editorSubscriptions(), newerSubscriptions);
    prefs.setStringPref(CONFIG.RULES_PREF, JSON.stringify([{ name: "New", domains: ["new.example"] }]));
    prefs.setStringPref(CONFIG.SKIP_DOMAINS_PREF, JSON.stringify(["skip.example"]));
    prefs.setStringPref(CONFIG.AI_ENGINE_PREF, "off");
    assert.equal(newer.querySelector(".zao-group-name").value, "New");
    assert.match(newer.querySelector(".zao-skip-editor").textContent, /skip\.example/);
    assert.equal(findPrefRow(newer, CONFIG.AI_OLLAMA_HOST_PREF).classList.contains(PREF_HIDDEN_CLASS), true);
  });

  it("restores rule and skip subscriptions when the newest dialog detaches", async (t) => {
    const { prefs, buildFullDialog } =
      createHarness(t, TABBED_DIALOG_PREFS, { queueChildListMutations: true });
    const { dialog: older } = buildFullDialog();
    setupSettingsObserver();
    const { dialog: newer } = buildFullDialog();
    await flushMutations();

    const writeRules = (name) => prefs.setStringPref(
      CONFIG.RULES_PREF, JSON.stringify([{ name, domains: ["test.example"] }]),
    );
    writeRules("Catch up");
    newer.remove();
    await flushMutations();
    assert.equal(older.querySelector(".zao-group-name").value, "Catch up");

    writeRules("Live again");
    prefs.setStringPref(CONFIG.SKIP_DOMAINS_PREF, JSON.stringify(["skip.example"]));
    assert.equal(older.querySelector(".zao-group-name").value, "Live again");
    assert.match(older.querySelector(".zao-skip-editor").textContent, /skip\.example/);
  });

  it("disposes popovers even when a dialog detaches before listener registration", async (t) => {
    const { makeEl, documentListeners, buildFullDialog } =
      createHarness(t, TABBED_DIALOG_PREFS, { queueChildListMutations: true });
    setupSettingsObserver();
    const nextTimer = () => new Promise((resolve) => setTimeout(resolve, 0));

    for (const registerFirst of [false, true]) {
      const { dialog } = buildFullDialog();
      await flushMutations();
      const anchor = dialog.querySelector(".zao-swatch");
      const pop = makeEl("div");
      anchor.getBoundingClientRect = pop.getBoundingClientRect =
        () => ({ left: 0, top: 0, bottom: 20, width: 20, height: 20 });
      mountAnchoredPopover(pop, anchor);
      if (registerFirst) {
        await nextTimer();
        assert.equal(documentListeners.get("mousedown")?.size, 1);
      }

      dialog.remove();
      await flushMutations();
      await nextTimer();
      assert.equal(pop.parentNode, null);
      assert.equal(documentListeners.get("mousedown")?.size ?? 0, 0);
      assert.equal(documentListeners.get("keydown")?.size ?? 0, 0);
    }
  });

  it("ignores queued discovery and pending stylesheet fetches after teardown", async (t) => {
    const { doc, buildFullDialog, observers, body } =
      createHarness(t, TABBED_DIALOG_PREFS, { queueChildListMutations: true });
    const { dialog } = buildFullDialog();
    let finishStylesheet;
    globalThis.fetch = async () => ({
      ok: true,
      text: () => new Promise((resolve) => { finishStylesheet = resolve; }),
    });
    setupSettingsObserver();
    await flushMutations();
    assert.equal(dialog.dataset.zaoTabsMounted, "true");

    const { dialog: queued } = buildFullDialog();
    const bodyObserver = observers.find((observer) => observer.target === body);
    const records = bodyObserver.takeRecords();
    teardownSettingsObserver();
    bodyObserver.cb(records);
    finishStylesheet("body { color: red; }");
    await flushMutations();

    assert.equal(queued.dataset.zaoTabsMounted, undefined);
    assert.equal(doc.head.children.length, 0);
  });

  it("avoids MutationObserver microtask loops on Gecko childList textContent/DOM mutations", async (t) => {
    const {
      body,
      observers,
      makeEl,
      buildFullDialog,
      resetTextContentWrites,
      getTextContentWrites,
    } = createHarness(t, TABBED_DIALOG_PREFS, { queueChildListMutations: true });

    setupSettingsObserver();
    const bodyObserver = observers.find((obs) => obs.target === body && obs.opts?.childList);
    assert.ok(bodyObserver);

    // Simulate Sine appending an empty dialog first, then populating separators and rows async.
    const { dialog, content } = buildFullDialog({ attach: false });
    const detachedContentChildren = content.children.splice(0, content.children.length);
    for (const child of detachedContentChildren) child.parentNode = null;

    body.appendChild(dialog);
    await flushMutations();
    assert.equal(dialog.querySelector(".zao-rules-editor"), null);

    for (const child of detachedContentChildren) {
      content.appendChild(child);
    }
    await flushMutations();

    // Injection ran once and its child mutations caused only one extra delivery.
    assert.equal(dialog.dataset.zaoTabsMounted, "true");
    assert.equal(dialog.querySelectorAll(".zao-rules-editor").length, 1);
    assert.equal(dialog.querySelectorAll(".zao-tab-bar").length, 1);
    assert.equal(bodyObserver.cbCalls, 3);

    const panel = dialog.querySelector(".zao-ai-panel");
    const rulesEditor = dialog.querySelector(".zao-rules-editor");
    const aiRefreshCalls = [];
    const origAiRefresh = panel._zaoRefresh;
    panel._zaoRefresh = (opts) => {
      aiRefreshCalls.push(opts);
      origAiRefresh(opts);
    };
    let rulesRefreshCalls = 0;
    const origRulesRefresh = rulesEditor._zaoRefresh;
    rulesEditor._zaoRefresh = (...args) => {
      rulesRefreshCalls += 1;
      origRulesRefresh(...args);
    };

    // Clicking Custom and mutating descendant nodes inside an injected dialog must not
    // re-fire refreshDialogPanels({ reopened: true }) or reset customForced.
    intentCard(panel, "custom").click();
    const probe = makeEl("span");
    probe.textContent = "first";
    panel.appendChild(probe);
    probe.textContent = "second";
    probe.replaceChildren(makeEl("em"));
    probe.remove();
    await flushMutations();

    assert.equal(aiRefreshCalls.length, 0);
    assert.equal(rulesRefreshCalls, 0);
    assert.equal(intentCard(panel, "custom").getAttribute("aria-checked"), "true");
    assert.ok(bodyObserver.cbCalls < 10);

    // Repeated no-op syncPanel() calls do not churn unchanged textContent nodes.
    resetTextContentWrites();
    origAiRefresh({ reopened: false });
    assert.equal(getTextContentWrites().length, 0);

    // Deliver a move and two open writes in the same batch. The dialog
    // stays mounted and refreshes once when it opens.
    const callsBeforeOpen = bodyObserver.cbCalls;
    dialog.setAttribute("open", "");
    body.appendChild(dialog);
    dialog.setAttribute("open", "");
    await flushMutations();

    assert.equal(aiRefreshCalls.length, 1);
    assert.deepEqual(aiRefreshCalls[0], { reopened: true });
    assert.equal(rulesRefreshCalls, 1);
    assert.equal(intentCard(panel, "review-learn").getAttribute("aria-checked"), "true");
    assert.ok(bodyObserver.cbCalls <= callsBeforeOpen + 2);

    // teardownSettingsObserver disconnects and removes _zaoOpenWatcher cleanly.
    const openWatcher = dialog._zaoOpenWatcher;
    assert.ok(openWatcher && openWatcher.active);
    teardownSettingsObserver();
    assert.equal(openWatcher.active, false);
    assert.equal(dialog._zaoOpenWatcher, undefined);

    dialog.setAttribute("open", "");
    await flushMutations();
    assert.equal(aiRefreshCalls.length, 1);
    assert.equal(rulesRefreshCalls, 1);
  });
});

describe("Settings dialog width rules", () => {
  const css = readFileSync(resolve(REPO_ROOT, "userChrome.css"), "utf8");

  it("lets the dialog shrink and cap at the shared width custom properties", () => {
    assert.match(css, /--zao-settings-dialog-max:\s*1200px;/);
    assert.match(css, /--zao-settings-column:\s*694px;/);
    assert.match(css, /dialog\.sineItemPreferenceDialog\.zao-our-dialog \{[^}]*min-width:\s*0 !important;/);
    assert.match(css, /max-width:\s*var\(--zao-settings-dialog-max\) !important;/);
    assert.match(css, /--zao-settings-panel-inset:\s*max\(0px, \(100% - var\(--zao-settings-column\)\) \/ 2\);/);
  });

  it("scopes the lower column inset to our dialog", () => {
    assert.match(css, /\.zao-our-dialog :is\(\.zao-rules-divider, \.zao-tab-panels\) \{\s*margin-inline: var\(--zao-settings-panel-inset\);/);
    assert.match(css, /\.zao-tab-bar \{[^}]*align-self:\s*center;/);
    assert.equal(css.match(/margin-inline: var\(--zao-settings-panel-inset\)/g).length, 1);
  });

  it("keeps the rules grid shrinkable so long chips never clip the remove button", () => {
    assert.match(css, /\.zao-row \{\s*display: grid;[^}]*grid-template-columns: 20px 52px 180px minmax\(0, 1fr\) 28px;/);
    assert.match(css, /@media \(max-width: 560px\) \{\s*\.zao-header,\s*\.zao-row \{\s*grid-template-columns: 20px 52px minmax\(96px, 28%\) minmax\(0, 1fr\) 28px;/);
  });
});

describe("Skip Domains pill styling", () => {
  it("uses the shared 999px pill radius for Skip Domains", (t) => {
    createHarness(t, { [CONFIG.SKIP_DOMAINS_PREF]: JSON.stringify(["localhost"]) });
    const skipEditor = buildSkipDomainsEditor();
    assert.equal(skipEditor.querySelectorAll(".zao-pill").length, 1);

    const css = readFileSync(resolve(REPO_ROOT, "userChrome.css"), "utf8");
    assert.match(css, /\n\.zao-pill \{[^}]*border-radius:\s*999px;/);
    assert.doesNotMatch(css, /\n\.zao-skip-editor \.zao-pill \{[^}]*border-radius:/);
  });
});

describe("Custom Icons row", () => {
  it("shows a live saved-icon count with short Upload and Manage buttons", (t) => {
    const icon = (name) => ({ id: `custom:${name}`, name, dataUrl: "data:image/png;base64,AAAA" });
    createHarness(t, { [CONFIG.CUSTOM_ICONS_PREF]: JSON.stringify([icon("a"), icon("b")]) });
    const editor = buildCustomIconsEditor();

    assert.equal(editor.querySelector(".zao-row-title")?.textContent, "Custom Icons");
    assert.equal(editor.querySelector(".zao-row-desc")?.textContent, "2 custom icons saved for group badges");
    const labels = editor.querySelectorAll(".zao-backup-btn").map((btn) => btn.textContent);
    assert.deepEqual(labels, ["Upload", "Manage"]);
  });
});

describe("settings auto scroll", () => {
  it("scrolls down on a tab choice or an opened drawer, not on first render", async (tc) => {
    const { buildFullDialog } = createHarness(tc, { [CONFIG.AI_ENGINE_PREF]: "ollama" });
    const { dialog } = buildFullDialog();
    const panel = buildAIPanel(dialog, { findPrefRow });
    installSettingsTabs(dialog, { aiPanel: panel, findPrefRow });
    const scrolls = [];
    const box = (top, bottom) => () => ({ top, bottom, height: bottom - top });
    dialog.scrollBy = ({ top }) => scrolls.push(top);
    dialog.getBoundingClientRect = box(0, 500);
    const drawer = dialog.querySelector(".zao-ai-drawer");
    const tabBar = dialog.querySelector(".zao-tab-bar");
    drawer.getBoundingClientRect = tabBar.getBoundingClientRect = box(400, 440);
    drawer.getBoundingClientRect = box(400, 700);
    dialog.querySelector(".zao-tab-panels").getBoundingClientRect = box(440, 900);
    const settle = () => new Promise((done) => setTimeout(done, 20));
    await settle();
    assert.deepEqual(scrolls, []);
    tabBar.querySelectorAll("button")[0].click();
    await settle();
    drawer.open = true;
    drawer.dispatchEvent({ type: "toggle", target: drawer });
    dialog.querySelector(".zao-tab-panels").dispatchEvent({ type: "toggle", target: drawer });
    await settle();
    assert.ok(scrolls.length >= 2);
    assert.equal(scrolls[0], 336);
    assert.equal(scrolls.at(-1), 216);
  });
});
