// Shared minimal DOM stub helpers for node:test suites.

/**
 * Create a minimal DOMTokenList-compatible classList backed by a Set.
 */
export const makeClassList = () => {
  const classes = new Set();
  return {
    add(name) {
      classes.add(name);
    },
    remove(name) {
      classes.delete(name);
    },
    contains(name) {
      return classes.has(name);
    },
    toggle(name, force) {
      const shouldHave = force === undefined ? !classes.has(name) : Boolean(force);
      if (shouldHave) classes.add(name);
      else classes.delete(name);
      return shouldHave;
    },
  };
};

/**
 * Create minimal set/get/remove/hasAttribute methods backed by a Map.
 */
export const makeAttrs = () => {
  const attrs = new Map();
  return {
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    removeAttribute(name) {
      attrs.delete(name);
    },
    hasAttribute(name) {
      return attrs.has(name);
    },
  };
};

/**
 * Install a minimal globalThis.CSS.escape stub and restore it after the test.
 */
export const installStubCSS = (t) => {
  const hadCSS = Object.prototype.hasOwnProperty.call(globalThis, "CSS");
  const prevCSS = globalThis.CSS;
  globalThis.CSS = { escape: (s) => s };
  t.after(() => {
    if (hadCSS) globalThis.CSS = prevCSS;
    else delete globalThis.CSS;
  });
};
