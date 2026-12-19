// Lightweight in-memory nsIPrefBranch mock for plain Node tests.
// Fires nsPref:changed synchronously using Gecko prefix-matching semantics.

// dupe:allow Gecko nsIPrefBranch observer topic literal shared by mock and tests
export const PREF_CHANGED_TOPIC = "nsPref:changed";

/**
 * Create an in-memory `nsIPrefBranch` shim seeded with `initialPrefs`.
 * Setters notify observers synchronously only when a value changes or was
 * previously unset; `clearUserPref` notifies only when the key existed.
 * Observer entries are snapshotted before dispatch so mutations stay safe.
 */
export const createMockPrefs = (initialPrefs = {}) => {
  const store = new Map(Object.entries(initialPrefs));
  const observers = [];

  const notify = (name) => {
    const snapshot = [...observers];
    for (const { domain, observer } of snapshot) {
      if (domain === "" || name.startsWith(domain)) {
        observer.observe(null, PREF_CHANGED_TOPIC, name);
      }
    }
  };

  const writePref = (name, next) => {
    const had = store.has(name);
    const prev = store.get(name);
    store.set(name, next);
    if (!had || prev !== next) {
      notify(name);
    }
  };

  return {
    getStringPref(name, def = "") {
      return store.has(name) ? String(store.get(name)) : def;
    },
    setStringPref(name, value) {
      writePref(name, String(value));
    },
    getBoolPref(name, def = false) {
      return store.has(name) ? Boolean(store.get(name)) : def;
    },
    setBoolPref(name, value) {
      writePref(name, Boolean(value));
    },
    getIntPref(name, def = 0) {
      if (!store.has(name)) return def;
      const val = store.get(name);
      return typeof val === "number" && Number.isFinite(val) ? Math.trunc(val) : def;
    },
    setIntPref(name, value) {
      const num = Number(value);
      if (!Number.isFinite(num)) {
        throw new TypeError(`setIntPref requires a finite number for "${name}"`);
      }
      writePref(name, Math.trunc(num));
    },
    prefHasUserValue(name) {
      return store.has(name);
    },
    clearUserPref(name) {
      if (store.delete(name)) {
        notify(name);
      }
    },
    addObserver(domain, observer) {
      observers.push({ domain, observer });
    },
    removeObserver(domain, observer) {
      const idx = observers.findIndex(
        (entry) => entry.domain === domain && entry.observer === observer,
      );
      if (idx !== -1) {
        observers.splice(idx, 1);
      }
    },
  };
};

/**
 * Install `globalThis.Services = { prefs }` for a test and return `{ prefs, restore }`.
 * Calling `restore()` deletes `globalThis.Services` if it was absent before
 * installation, or restores its previous own-property value otherwise.
 */
export const installMockServices = (initialPrefs = {}) => {
  const hadServices = Object.prototype.hasOwnProperty.call(globalThis, "Services");
  const prevServices = globalThis.Services;
  const prefs = createMockPrefs(initialPrefs);
  globalThis.Services = { prefs };

  const restore = () => {
    if (hadServices) {
      globalThis.Services = prevServices;
    } else {
      delete globalThis.Services;
    }
  };

  return { prefs, restore };
};
