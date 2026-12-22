// Stateful fake Zen 1.27b DOM + gBrowser harness for plain Node tests.
// Models multi-workspace tabsContainers, strict addTabGroup(insertBefore) semantics,
// collapsed tab-groups, split-view groups, and wand buttons per workspace.

import { ARIA_LABEL_ATTR, PRESET_COLORS } from "../../modules/config.mjs";
import { ARIA_HIDDEN_ATTR, TAB_GROUP_TAG, WORKSPACE_ID_ATTR } from "../../modules/tabs.mjs";
import { NATIVE_TAB_GROUP_COLOR_PROPS } from "../../modules/groups.mjs";

export { ARIA_HIDDEN_ATTR };
export const COLLAPSED_ATTR = "collapsed"; // dupe:allow Zen/XUL boolean attribute name

/**
 * Create a deferred promise with exposed `resolve` and `reject` handles for async tests.
 */
export const createDeferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const splitTopLevelCommas = (selector) => {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const ch of String(selector || "")) {
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
};

const matchesSimpleSelector = (el, rawSelector) => {
  let sel = rawSelector.trim();
  if (!sel || !el) return false;

  const notMatches = [];
  sel = sel.replace(/:not\(([^)]+)\)/g, (_m, inner) => {
    notMatches.push(inner.trim());
    return "";
  });

  for (const neg of notMatches) {
    if (matchesSimpleSelector(el, neg)) return false;
  }

  const attrMatches = [];
  sel = sel.replace(/\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_m, key, dq, sq, bare) => {
    const val = dq ?? sq ?? bare;
    attrMatches.push({ key: key.trim(), hasValue: val !== undefined, val });
    return "";
  });

  const ids = [];
  sel = sel.replace(/#([A-Za-z0-9_-]+)/g, (_m, id) => {
    ids.push(id);
    return "";
  });

  const classes = [];
  sel = sel.replace(/\.([A-Za-z0-9_-]+)/g, (_m, cls) => {
    classes.push(cls);
    return "";
  });

  const tag = sel.trim().toLowerCase();
  if (tag && tag !== "*" && el.tagName.toLowerCase() !== tag) return false;
  for (const id of ids) {
    if (el.id !== id) return false;
  }
  for (const cls of classes) {
    if (!el.classList.contains(cls)) return false;
  }
  for (const attr of attrMatches) {
    if (!el.hasAttribute(attr.key)) return false;
    if (attr.hasValue && el.getAttribute(attr.key) !== attr.val) return false;
  }
  return true;
};

const matchSelectorList = (el, selector) =>
  splitTopLevelCommas(selector).some((part) => matchesSimpleSelector(el, part));

const createStyleMap = () => {
  const props = new Map();
  return {
    setProperty(name, value) {
      props.set(name, String(value));
    },
    removeProperty(name) {
      props.delete(name);
    },
    getPropertyValue(name) {
      return props.get(name) || "";
    },
  };
};

const createClassList = (el) => {
  const readSet = () =>
    new Set(
      (el.getAttribute("class") || "")
        .split(/\s+/)
        .filter(Boolean),
    );
  const writeSet = (set) => {
    if (set.size === 0) el.removeAttribute("class");
    else el.setAttribute("class", [...set].join(" "));
  };
  return {
    add(...names) {
      const set = readSet();
      for (const n of names) if (n) set.add(n);
      writeSet(set);
    },
    remove(...names) {
      const set = readSet();
      for (const n of names) set.delete(n);
      writeSet(set);
    },
    toggle(name, force) {
      const set = readSet();
      const shouldAdd = force === undefined ? !set.has(name) : Boolean(force);
      if (shouldAdd) set.add(name);
      else set.delete(name);
      writeSet(set);
      return shouldAdd;
    },
    contains(name) {
      return readSet().has(name);
    },
  };
};

const collectDescendants = (root, selector) => {
  const results = [];
  const parts = splitTopLevelCommas(selector);
  const directScopeParts = parts
    .filter((p) => p.startsWith(":scope >"))
    .map((p) => p.slice(":scope >".length).trim());
  const generalParts = parts.filter((p) => !p.startsWith(":scope >"));

  const walk = (node) => {
    for (const child of node.children) {
      if (
        (directScopeParts.length > 0 &&
          node === root &&
          directScopeParts.some((p) => matchesSimpleSelector(child, p))) ||
        (generalParts.length > 0 &&
          generalParts.some((p) => matchesSimpleSelector(child, p)))
      ) {
        results.push(child);
      }
      walk(child);
    }
  };
  walk(root);
  return results;
};

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName).toLowerCase();
    this.nodeType = 1;
    this.ownerDocument = ownerDocument;
    this._attrs = new Map();
    this.children = [];
    this.parentNode = null;
    this.style = createStyleMap();
    this.classList = createClassList(this);
    this.dataset = {};
    this._textContent = "";
    this.offsetWidth = 0;
    this._listeners = new Map();
  }

  get id() {
    return this._attrs.get("id") || "";
  }

  set id(value) {
    if (value == null || value === "") this._attrs.delete("id");
    else this._attrs.set("id", String(value));
  }

  get className() {
    return this._attrs.get("class") || "";
  }

  set className(value) {
    if (!value) this._attrs.delete("class");
    else this._attrs.set("class", String(value));
  }

  get textContent() {
    return this._textContent;
  }

  set textContent(value) {
    this._textContent = value == null ? "" : String(value);
  }

  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument.documentElement) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get firstChild() {
    return this.children[0] || null;
  }

  get lastChild() {
    return this.children[this.children.length - 1] || null;
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx >= 0 ? this.parentNode.children[idx + 1] || null : null;
  }

  get previousSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx > 0 ? this.parentNode.children[idx - 1] || null : null;
  }

  get nextElementSibling() {
    return this.nextSibling;
  }

  get previousElementSibling() {
    return this.previousSibling;
  }

  getAttribute(name) {
    return this._attrs.has(name) ? this._attrs.get(name) : null;
  }

  setAttribute(name, value) {
    this._attrs.set(name, String(value));
  }

  removeAttribute(name) {
    this._attrs.delete(name);
  }

  hasAttribute(name) {
    return this._attrs.has(name);
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  appendChild(child) {
    return this.insertBefore(child, null);
  }

  insertBefore(child, refNode) {
    if (!child) throw new TypeError("insertBefore requires a child element");
    if (child === refNode) return child;
    if (child.parentNode) {
      const oldIdx = child.parentNode.children.indexOf(child);
      if (oldIdx >= 0) child.parentNode.children.splice(oldIdx, 1);
    }
    child.parentNode = this;
    if (refNode == null) {
      this.children.push(child);
    } else {
      const refIdx = this.children.indexOf(refNode);
      if (refIdx < 0) {
        throw new Error("insertBefore reference node is not a child of this parent");
      }
      this.children.splice(refIdx, 0, child);
    }
    return child;
  }

  prepend(...nodes) {
    for (let i = nodes.length - 1; i >= 0; i--) {
      this.insertBefore(nodes[i], this.firstChild);
    }
  }

  before(...nodes) {
    if (!this.parentNode) return;
    for (const node of nodes) {
      this.parentNode.insertBefore(node, this);
    }
  }

  replaceWith(node) {
    this.before(node);
    this.remove();
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }

  matches(selector) {
    return matchSelectorList(this, selector);
  }

  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    return collectDescendants(this, selector);
  }

  querySelector(selector) {
    return collectDescendants(this, selector)[0] || null;
  }

  addEventListener(type, fn, opts) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
    this._listeners.get(type).push({ fn, capture, opts });
  }
  removeEventListener(type, fn, opts) {
    const list = this._listeners.get(type);
    if (!list) return;
    const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
    const idx = list.findIndex((entry) => entry.fn === fn && entry.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatchEvent(event) {
    const evt = event || {};
    if (!evt.target) evt.target = this;
    const list = [...(this._listeners.get(evt.type) || [])];
    for (const entry of list) entry.fn(evt);
    return true;
  }
}

const createGroupElement = (doc, { label = "", color = "", collapsed = false, isSplitView = false, useGroupContainer = true } = {}) => {
  const group = new FakeElement(TAB_GROUP_TAG, doc);
  if (isSplitView) {
    group.setAttribute("split-view-group", "true");
  }
  const groupContainer = useGroupContainer ? new FakeElement("vbox", doc) : group;
  if (useGroupContainer) {
    groupContainer.className = "tab-group-container";
    group.appendChild(groupContainer);
  }
  group.groupContainer = groupContainer;

  Object.defineProperty(group, "label", {
    configurable: true,
    get() {
      return this.getAttribute("label") || "";
    },
    set(val) {
      const next = val == null ? "" : String(val);
      if (next) this.setAttribute("label", next);
      else this.removeAttribute("label");
      let labelEl = this.querySelector(".tab-group-label");
      if (labelEl) {
        labelEl.textContent = next;
        labelEl.setAttribute(ARIA_LABEL_ATTR, next);
      } else if (next) {
        labelEl = new FakeElement("label", doc);
        labelEl.className = "tab-group-label";
        labelEl.textContent = next;
        labelEl.setAttribute(ARIA_LABEL_ATTR, next);
        labelEl.setAttribute("aria-expanded", this.hasAttribute(COLLAPSED_ATTR) ? "false" : "true");
        this.prepend(labelEl);
      }
    },
  });

  // Match Zen 1.27b tabgroup.mjs:125, 348-386: stores color in private
  // #colorCode (not backed by a `color` attribute) and always writes all
  // 7 --tab-group-* inline vars, producing invalid var(--tab-group-) if "".
  let colorCode = "";
  Object.defineProperty(group, "color", {
    configurable: true,
    get() {
      return colorCode;
    },
    set(val) {
      const next = val == null ? "" : String(val);
      colorCode = next;
      for (const prop of NATIVE_TAB_GROUP_COLOR_PROPS) {
        this.style.setProperty(prop, `var(--tab-group-${next})`);
      }
    },
  });

  if (label) group.label = label;

  Object.defineProperty(group, COLLAPSED_ATTR, {
    get() {
      return this.hasAttribute(COLLAPSED_ATTR);
    },
    set(val) {
      const next = Boolean(val);
      if (next) this.setAttribute(COLLAPSED_ATTR, "");
      else this.removeAttribute(COLLAPSED_ATTR);
      const labelEl = this.querySelector(".tab-group-label");
      if (labelEl) labelEl.setAttribute("aria-expanded", next ? "false" : "true");
      for (const tab of this.querySelectorAll("tab")) {
        if (next && !tab.hasAttribute("selected")) {
          tab.setAttribute(ARIA_HIDDEN_ATTR, "true");
        } else {
          tab.removeAttribute(ARIA_HIDDEN_ATTR);
        }
      }
    },
  });

  Object.defineProperty(group, "tabs", {
    get() {
      return this.querySelectorAll("tab");
    },
  });

  if (color) group.color = color;
  if (collapsed) group.collapsed = true;
  return group;
};

/**
 * Create a stateful fake Zen 1.27b environment with multiple workspaces,
 * strict `gBrowser.addTabGroup(tabs, { insertBefore })` semantics (throws
 * TypeError when `insertBefore == null` and never unwraps `insertBefore.group`),
 * split-view containers, and per-workspace wand buttons.
 */
/** Give every <dialog> the env creates a fake showModal/close; `onShow` receives it. */
export const stubModalDialogs = (env, onShow) => {
  const createNS = env.document.createElementNS.bind(env.document);
  env.document.createElementNS = (ns, tag) => {
    const el = createNS(ns, tag);
    el.focus = () => {};
    if (tag === "dialog") {
      el.showModal = () => { el.open = true; onShow(el); };
      el.close = () => { el.open = false; };
    }
    return el;
  };
};

export const createFakeZenEnv = ({
  workspaces = ["ws-a", "ws-b"],
  activeWorkspace = workspaces[0],
  useGroupContainer = true,
  includePeriphery = true,
} = {}) => {
  const doc = {
    documentElement: null,
    _listeners: new Map(),
    addEventListener(type, fn) {
      if (!doc._listeners.has(type)) doc._listeners.set(type, []);
      doc._listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = doc._listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      const list = [...(doc._listeners.get(event?.type) || [])];
      for (const fn of list) fn(event);
      return true;
    },
    createElement(tag) {
      return new FakeElement(tag, doc);
    },
    createXULElement(tag) {
      return new FakeElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return new FakeElement(tag, doc);
    },
    getElementById(id) {
      return doc.documentElement.querySelector(`#${id}`);
    },
    querySelector(selector) {
      return doc.documentElement.querySelector(selector);
    },
    querySelectorAll(selector) {
      return doc.documentElement.querySelectorAll(selector);
    },
  };

  const root = new FakeElement("window", doc);
  doc.documentElement = root;
  doc.body = root;

  const workspaceMap = new Map();
  let currentWorkspaceId = activeWorkspace;
  let nextDefaultColorIdx = 0;

  for (const wsId of workspaces) {
    const wsEl = new FakeElement("zen-workspace", doc);
    wsEl.id = wsId;

    const separator = new FakeElement("vbox", doc);
    separator.className = "pinned-tabs-container-separator";
    const wandBtn = new FakeElement("toolbarbutton", doc);
    wandBtn.id = "tab-wand-button";
    separator.appendChild(wandBtn);
    wsEl.appendChild(separator);

    const tabsContainer = new FakeElement("arrowscrollbox", doc);
    tabsContainer.className = "zen-workspace-tabs-section";
    if (includePeriphery) {
      const periphery = new FakeElement("vbox", doc);
      periphery.id = "tabbrowser-arrowscrollbox-periphery";
      tabsContainer.appendChild(periphery);
    }
    wsEl.appendChild(tabsContainer);
    wsEl.tabsContainer = tabsContainer;

    root.appendChild(wsEl);
    workspaceMap.set(wsId, wsEl);
  }

  const gZenWorkspaces = {
    get activeWorkspace() {
      return currentWorkspaceId;
    },
    set activeWorkspace(id) {
      currentWorkspaceId = id;
    },
    get activeWorkspaceElement() {
      return workspaceMap.get(currentWorkspaceId) || null;
    },
    workspaceElement(id) {
      return workspaceMap.get(id) || null;
    },
    switchWorkspace(id) {
      currentWorkspaceId = id;
    },
    makeSureEmptyTabIsFirst() {},
    updateTabsContainers() {},
  };

  const gBrowser = {
    get tabs() {
      return doc.querySelectorAll("tab");
    },
    tabContainer: {
      _invalidateCachedTabs() {},
    },
    getBrowserForTab(tab) {
      return tab?.linkedBrowser || tab?._linkedBrowser || null;
    },
    addTabGroup(tabsAndSplitViews, { insertBefore, label = "", color = "" } = {}) {
      if (insertBefore == null) {
        throw new TypeError("Cannot read properties of null (reading 'before')");
      }
      // Match Zen 1.27b: assign a default native color when none is specified.
      const nativeColor = color || PRESET_COLORS[nextDefaultColorIdx++ % PRESET_COLORS.length].name;
      const group = createGroupElement(doc, { label, color: nativeColor, useGroupContainer });
      // Match Zen 1.27b: calls insertBefore.before(group) directly with no unwrapping.
      insertBefore.before(group);
      for (const item of tabsAndSplitViews || []) {
        if (item) group.groupContainer.appendChild(item);
      }
      // Match Zen 1.27b Tabbrowser.sys.mjs:4556-4563: empty groups are removed and return null.
      if (!group.tabs.length) {
        group.remove();
        return null;
      }
      return group;
    },
    moveTabToExistingGroup(tab, group) {
      if (!tab || !group) {
        throw new TypeError("moveTabToExistingGroup requires tab and group");
      }
      const target = group.groupContainer || group;
      target.appendChild(tab);
    },
    ungroupTab(tab) {
      const group = tab?.closest?.("tab-group:not([split-view-group])");
      if (!group || !group.parentNode) return;
      group.parentNode.insertBefore(tab, group);
    },
    handleTabMove(_el, moveFn) {
      moveFn?.();
    },
  };

  const win = {
    gZenWorkspaces,
    gBrowser,
    document: doc,
    confirm: () => true,
  };

  const getInsertBeforeEnd = (wsEl) =>
    wsEl.tabsContainer.querySelector("#tabbrowser-arrowscrollbox-periphery") || null;

  const addTab = (
    workspaceId,
    {
      url = "https://example.com/",
      title = "Example",
      pinned = false,
      closing = false,
      essential = false,
      empty = false,
      glance = false,
      group = null,
      splitView = null,
    } = {},
  ) => {
    const wsEl = workspaceMap.get(workspaceId);
    if (!wsEl) throw new Error(`Unknown workspace: ${workspaceId}`);
    const tab = new FakeElement("tab", doc);
    tab.setAttribute(WORKSPACE_ID_ATTR, workspaceId);
    tab.setAttribute("label", title);
    tab.pinned = Boolean(pinned);
    tab.closing = Boolean(closing);
    if (essential) tab.setAttribute("zen-essential", "true");
    if (empty) tab.setAttribute("zen-empty-tab", "true");
    if (glance) tab.setAttribute("zen-glance-tab", "true");
    tab.linkedBrowser = { currentURI: { spec: url } };

    tab.navigate = (nextUrl, nextTitle) => {
      tab.linkedBrowser.currentURI.spec = nextUrl;
      if (nextTitle !== undefined) tab.setAttribute("label", nextTitle);
    };
    tab.close = () => {
      tab.closing = true;
      tab.remove();
    };
    tab.moveToWorkspace = (nextWsId) => {
      const nextWs = workspaceMap.get(nextWsId);
      if (!nextWs) throw new Error(`Unknown workspace: ${nextWsId}`);
      tab.setAttribute(WORKSPACE_ID_ATTR, nextWsId);
      nextWs.tabsContainer.insertBefore(tab, getInsertBeforeEnd(nextWs));
    };

    if (splitView) {
      splitView.groupContainer.appendChild(tab);
    } else if (group) {
      group.groupContainer.appendChild(tab);
    } else {
      wsEl.tabsContainer.insertBefore(tab, getInsertBeforeEnd(wsEl));
    }
    return tab;
  };

  const addGroup = (
    workspaceId,
    { label = "Group", color = "", collapsed = false, tabs = [] } = {},
  ) => {
    const wsEl = workspaceMap.get(workspaceId);
    if (!wsEl) throw new Error(`Unknown workspace: ${workspaceId}`);
    const group = createGroupElement(doc, { label, color, collapsed, useGroupContainer });
    wsEl.tabsContainer.insertBefore(group, getInsertBeforeEnd(wsEl));
    for (const tab of tabs) {
      group.groupContainer.appendChild(tab);
    }
    return group;
  };

  const addSplitView = (workspaceId, tabs = [], { group = null } = {}) => {
    const wsEl = workspaceMap.get(workspaceId);
    if (!wsEl) throw new Error(`Unknown workspace: ${workspaceId}`);
    const split = createGroupElement(doc, { isSplitView: true, useGroupContainer });
    if (group) {
      group.groupContainer.appendChild(split);
    } else {
      wsEl.tabsContainer.insertBefore(split, getInsertBeforeEnd(wsEl));
    }
    for (const tab of tabs) {
      split.groupContainer.appendChild(tab);
    }
    return split;
  };

  const install = () => {
    const prev = {
      hadWindow: Object.prototype.hasOwnProperty.call(globalThis, "window"),
      window: globalThis.window,
      hadDocument: Object.prototype.hasOwnProperty.call(globalThis, "document"),
      document: globalThis.document,
      hadGBrowser: Object.prototype.hasOwnProperty.call(globalThis, "gBrowser"),
      gBrowser: globalThis.gBrowser,
    };
    globalThis.window = win;
    globalThis.document = doc;
    globalThis.gBrowser = gBrowser;
    return () => {
      if (prev.hadWindow) globalThis.window = prev.window;
      else delete globalThis.window;
      if (prev.hadDocument) globalThis.document = prev.document;
      else delete globalThis.document;
      if (prev.hadGBrowser) globalThis.gBrowser = prev.gBrowser;
      else delete globalThis.gBrowser;
    };
  };

  return {
    window: win,
    document: doc,
    gBrowser,
    gZenWorkspaces,
    addTab,
    addGroup,
    addSplitView,
    getWorkspace: (id) => workspaceMap.get(id) || null,
    getWandButton: (id) => workspaceMap.get(id)?.querySelector("#tab-wand-button") || null,
    install,
  };
};
