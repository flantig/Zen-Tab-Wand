import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CONFIG, HTML_NS, PREF_HIDDEN_CLASS, bgForName, buildGradientCss } from "../modules/config.mjs";
import {
  SETTINGS_TABS,
  SECTION_LABELS,
  injectSectionDescriptions,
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
import { buildSkipDomainsEditor } from "../modules/widget.mjs";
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

  const notifyAttr = (target, attrName) => {
    for (const obs of [...observers]) {
      if (!obs.active || obs.target !== target || !obs.opts?.attributes) continue;
      if (obs.opts.attributeFilter && !obs.opts.attributeFilter.includes(attrName)) continue;
      obs.cb([{ type: "attributes", target, attributeName: attrName }], obs);
    }
  };

  const notifyChildList = (target, { addedNodes = [], removedNodes = [] } = {}) => {
    if (!queueChildListMutations) return;
    for (const obs of [...observers]) {
      if (!obs.active || !obs.opts?.childList || !obs.target) continue;
      const matched =
        obs.target === target || (obs.opts.subtree && obs.target.contains?.(target));
      if (!matched) continue;
      obs.queue.push({ type: "childList", target, addedNodes, removedNodes });
      if (!obs.scheduled) {
        obs.scheduled = true;
        queueMicrotask(() => {
          obs.scheduled = false;
          if (!obs.active || obs.queue.length === 0) return;
          if (obs.cbCalls >= MAX_OBSERVER_WAVES) return;
          const records = obs.queue.splice(0);
          obs.cbCalls += 1;
          obs.recordCount += records.length;
          obs.cb(records, obs);
        });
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
      isConnected: true,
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
        attrs.setAttribute(name, s);
        if (name === "class") el.className = s;
        else if (name === "id") el.id = s;
        else if (name === "type") el.type = s;
        else if (name === "disabled") el.disabled = true;
        notifyAttr(el, name);
      },
      getAttribute: attrs.getAttribute,
      removeAttribute(name) {
        attrs.removeAttribute(name);
        if (name === "disabled") el.disabled = false;
        notifyAttr(el, name);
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

  const doc = {
    documentElement: docEl,
    body,
    head,
    activeElement: null,
    createElement: makeEl,
    createElementNS(ns, tag) {
      assert.equal(ns, HTML_NS);
      return makeEl(tag);
    },
    createTextNode(str) {
      return { nodeType: 3, textContent: String(str ?? ""), parentNode: null, remove() {} };
    },
    querySelector: (sel) => collectMatching(docEl, sel)[0] || null,
    querySelectorAll: (sel) => collectMatching(docEl, sel),
    addEventListener() {},
    removeEventListener() {},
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
    injectSectionDescriptions(dialog);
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

    // Orphan separators and descriptions are hidden via class, never removed.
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
      assert.equal(sep.nextElementSibling.classList.contains(PREF_HIDDEN_CLASS), true);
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
  it("writes canonical 'off', reparents 4 drawer rows, and hides only the 4 mode/engine rows", (t) => {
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

    // Drawer reparents the 4 connection/performance rows without cloning.
    const drawer = panel.querySelector(".zao-ai-drawer");
    const drawerBody = drawer.querySelector(".zao-ai-drawer-body");
    assert.equal(drawerBody.children.length, 4);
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
      .find((b) => b.querySelector(".zao-ai-heading")?.textContent === "Learn keyword rules from tabs");
    const titleCaption = titleBlock.querySelector(".zao-ai-caption");

    assert.equal(intentCard(panel, "review-learn").getAttribute("aria-checked"), "true");
    assert.equal(titleBlock.hidden, false);
    assert.match(wandText.textContent, /It also proposes keyword rules from tab titles\./);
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
    assert.equal(segBtn(panel, "Learn keyword rules from tabs", "off").disabled, true);
    assert.equal(wandNote.hidden, false);
    assert.match(wandNote.textContent, /^Note: Paused while sorting once/);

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
    assert.match(titleCaption.textContent, /Zen edit dialog mode/);
    assert.equal(prefs.getStringPref(CONFIG.AI_TITLE_LEARNING_PREF), "review-save-simple");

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
  it("guards updateConditionalFields when tabbed, refreshes on both reopen paths, and leaks no observers", (t) => {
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

    // Dual reopen hook #2: _zaoOpenWatcher MutationObserver on dialog "open" attribute.
    intentCard(panel, "custom").click();
    assert.equal(intentCard(panel, "custom").getAttribute("aria-checked"), "true");
    prefs.setStringPref(CONFIG.SKIP_DOMAINS_PREF, JSON.stringify(["localhost", "example.com"]));
    dialog.setAttribute("open", "");
    assert.equal(intentCard(panel, "review-learn").getAttribute("aria-checked"), "true");
    assert.match(
      dialog.querySelector(".zao-backup-summary").textContent,
      /2 skip domains/,
    );
    assert.equal(dialog.querySelectorAll(".zao-tab-bar").length, 1);

    // Teardown leaves zero leaked pref observers on Services.prefs.
    assert.ok(trackedObservers.length > 0);
    teardownSettingsObserver();
    assert.equal(trackedObservers.length, 0);

    // Dual reopen hook #1: early-return onOurDialogFound (re-scanning mounted dialog).
    intentCard(panel, "custom").click();
    assert.equal(intentCard(panel, "custom").getAttribute("aria-checked"), "true");
    prefs.setStringPref(CONFIG.SKIP_DOMAINS_PREF, JSON.stringify([]));
    setupSettingsObserver();
    assert.equal(intentCard(panel, "review-learn").getAttribute("aria-checked"), "true");
    assert.match(
      dialog.querySelector(".zao-backup-summary").textContent,
      /0 skip domains/,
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

  it("avoids MutationObserver microtask loops on Gecko childList textContent/DOM mutations", async (t) => {
    const flushMicrotasks = async () => {
      for (let i = 0; i < 12; i++) {
        await Promise.resolve();
      }
    };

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
    await flushMicrotasks();
    assert.equal(dialog.querySelector(".zao-rules-editor"), null);

    for (const child of detachedContentChildren) {
      content.appendChild(child);
    }
    await flushMicrotasks();

    // Injection ran once and drained self-mutations without entering a microtask storm.
    assert.equal(dialog.dataset.zaoTabsMounted, "true");
    assert.equal(dialog.querySelectorAll(".zao-rules-editor").length, 1);
    assert.equal(dialog.querySelectorAll(".zao-tab-bar").length, 1);
    assert.equal(bodyObserver.cbCalls, 2);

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
    await flushMicrotasks();

    assert.equal(aiRefreshCalls.length, 0);
    assert.equal(rulesRefreshCalls, 0);
    assert.equal(intentCard(panel, "custom").getAttribute("aria-checked"), "true");
    assert.ok(bodyObserver.cbCalls < 10);

    // Repeated no-op syncPanel() calls do not churn unchanged textContent nodes.
    resetTextContentWrites();
    origAiRefresh({ reopened: false });
    assert.equal(getTextContentWrites().length, 0);

    // Reopening via dialog [open] attribute still triggers a single clean refresh
    // and drains its own childList mutations without looping.
    const callsBeforeOpen = bodyObserver.cbCalls;
    dialog.setAttribute("open", "");
    await flushMicrotasks();

    assert.equal(aiRefreshCalls.length, 1);
    assert.deepEqual(aiRefreshCalls[0], { reopened: true });
    assert.equal(rulesRefreshCalls, 1);
    assert.equal(intentCard(panel, "review-learn").getAttribute("aria-checked"), "true");
    assert.equal(bodyObserver.cbCalls, callsBeforeOpen);

    // teardownSettingsObserver disconnects and removes _zaoOpenWatcher cleanly.
    const openWatcher = dialog._zaoOpenWatcher;
    assert.ok(openWatcher && openWatcher.active);
    teardownSettingsObserver();
    assert.equal(openWatcher.active, false);
    assert.equal(dialog._zaoOpenWatcher, undefined);

    dialog.setAttribute("open", "");
    await flushMicrotasks();
    assert.equal(aiRefreshCalls.length, 1);
    assert.equal(rulesRefreshCalls, 1);
  });
});

describe("Skip Domains pill styling", () => {
  it("keeps shared 999px .zao-pill chips on both Group Rules and Skip Domains", (t) => {
    createHarness(t, { [CONFIG.SKIP_DOMAINS_PREF]: JSON.stringify(["localhost"]) });
    const skipEditor = buildSkipDomainsEditor();
    assert.equal(skipEditor.querySelectorAll(".zao-pill").length, 1);

    const css = readFileSync(resolve(REPO_ROOT, "userChrome.css"), "utf8");
    assert.match(
      css,
      /\.zao-rules-editor\s+\.zao-pill,\s*\.zao-skip-editor\s+\.zao-pill\s*\{[^}]*border-radius:\s*999px;/,
    );
  });
});
