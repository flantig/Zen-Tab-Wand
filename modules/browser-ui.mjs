// Zen Tab Wand - browser-context UI: tidy button, progress states, workspace hooks.

import { ARIA_LABEL_ATTR, CONFIG, LOG, isValidHex, isValidProgressStyle } from "./config.mjs";
import { getWorkspaceElement } from "./groups.mjs";
import { getProgressColor, getProgressStyle } from "./rules.mjs";
import { domCache } from "./tabs.mjs";
import { handleOrganizeClick } from "./click-handler.mjs";

const DEFAULT_WAND_TOOLTIP = "Zen Tab Wand: sort tabs";

// Lucide "wand-sparkles" - the magic wand with a sparkle around the tip.
// Inline SVG (not an icon-font / external file) so it inherits currentColor from
// the toolbar theme and animates cleanly with the .zao-wiggling class.
const WAND_ICON_SVG = `
  <svg class="zao-wand-icon" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24"
       fill="none" stroke="currentColor" stroke-width="2"
       stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M15 4V2"/>
    <path d="M15 16v-2"/>
    <path d="M8 9h2"/>
    <path d="M20 9h2"/>
    <path d="M17.8 11.8 19 13"/>
    <path d="M15 9h.01"/>
    <path d="M17.8 6.2 19 5"/>
    <path d="m3 21 9-9"/>
    <path d="M12.2 6.2 11 5"/>
  </svg>
`;

const STOP_ICON_SVG = `
  <svg class="zao-stop-icon" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24"
       aria-hidden="true">
    <rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor"/>
  </svg>
`;

const PROGRESS_RING_SVG = `
  <svg class="zao-progress-ring" xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24"
       aria-hidden="true">
    <circle class="zao-progress-ring-track" cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="2"/>
    <circle class="zao-progress-ring-arc" cx="12" cy="12" r="10" fill="none" stroke-width="2"
            stroke-linecap="round" pathLength="100"/>
  </svg>
`;

const PROGRESS_STYLE_ATTR = "data-zao-progress-style";
const PROGRESS_ATTRS = [PROGRESS_STYLE_ATTR, "data-zao-progress-state"];
const PROGRESS_VARS = ["--zao-progress-pct", "--zao-progress-ratio", "--zao-progress-color"];
const THINKING_CLASS = "zao-thinking";
const BUTTON_SELECTOR = `#${CONFIG.BUTTON_ID}`;
const SEPARATOR_SELECTOR = ".pinned-tabs-container-separator";

// Stores active progress state keyed by workspace element so separator
// re-injection only re-applies state within its owning workspace.
const activeProgressByWorkspace = new WeakMap();

const USER_SCROLL_EVENTS = ["wheel", "pointerdown", "touchstart"];
const USER_SCROLL_LISTENER_OPTS = Object.freeze({ capture: true, passive: true });
const SCROLL_GUARD_TIMEOUT_MS = 1000;
const activeScrollGuardByBox = new WeakMap();

const cancelAnimFrame = (id) => {
  if (!id) return;
  const win = globalThis.window;
  if (win?.cancelAnimationFrame) {
    win.cancelAnimationFrame(id);
  } else {
    globalThis.cancelAnimationFrame?.(id);
  }
};

const requestAnimFrame = (cb) => {
  const win = globalThis.window;
  if (win?.requestAnimationFrame) {
    return win.requestAnimationFrame(cb);
  }
  return globalThis.requestAnimationFrame ? globalThis.requestAnimationFrame(cb) : 0;
};

const computeTargetScrollTop = (workspaceEl, scroller) => {
  const clientHeight = Number(scroller.clientHeight);
  if (!Number.isFinite(clientHeight) || clientHeight <= 0) return 0;

  const sep = workspaceEl.querySelector?.(SEPARATOR_SELECTOR);
  const scrollerRect = scroller.getBoundingClientRect?.();
  const sepRect = sep?.getBoundingClientRect?.();
  if (
    !scrollerRect ||
    !sepRect ||
    !Number.isFinite(scrollerRect.top) ||
    !Number.isFinite(sepRect.top) ||
    !Number.isFinite(sepRect.bottom) ||
    sepRect.bottom <= sepRect.top
  ) {
    return 0;
  }

  const curScrollTop = Number(scroller.scrollTop) || 0;
  const sepContentTop = sepRect.top - scrollerRect.top + curScrollTop;
  const sepContentBottom = sepRect.bottom - scrollerRect.top + curScrollTop;
  if (sepContentBottom <= clientHeight) return 0;

  const rawTarget = Math.max(0, Math.floor(sepContentTop));
  const scrollHeight = Number(scroller.scrollHeight);
  if (Number.isFinite(scrollHeight) && scrollHeight > 0) {
    return Math.min(rawTarget, Math.max(0, scrollHeight - clientHeight));
  }
  return rawTarget;
};

/**
 * Scroll `workspaceId`'s sidebar scrollbox back to the top (or the minimal
 * offset keeping `.pinned-tabs-container-separator` visible) and neutralize
 * Zen's async tab-move scroll jumps (`_backgroundTabScrollPromise`,
 * `promiseDocumentFlushed`, and `_ensureElementIsVisibleAnimationFrame`).
 * Cancels immediately if the user scrolls manually, a newer call supersedes it,
 * or the bounded safety timeout elapses.
 */
export function scrollWorkspaceToTop(workspaceId, opts = {}) {
  const workspaceEl = getWorkspaceElement(workspaceId);
  const arrowScrollbox = workspaceEl?.scrollbox;
  const scroller = arrowScrollbox?.scrollbox;
  if (!scroller) return;

  activeScrollGuardByBox.get(arrowScrollbox)?.();

  // Capture on the ancestor workspace element so manual wheel scrolling cancels
  // before Zen 1.27b's capture-phase wheel handler on arrowScrollbox calls
  // stopImmediatePropagation().
  const eventTarget = workspaceEl?.addEventListener ? workspaceEl : arrowScrollbox;
  const targetTop = computeTargetScrollTop(workspaceEl, scroller);
  let userCancelled = false;
  let cleanedUp = false;
  let pendingRafId = 0;
  let fallbackTimer = null;

  const snapTop = () => {
    if (arrowScrollbox._ensureElementIsVisibleAnimationFrame) {
      cancelAnimFrame(arrowScrollbox._ensureElementIsVisibleAnimationFrame);
      arrowScrollbox._ensureElementIsVisibleAnimationFrame = 0;
    }
    if (scroller.scrollTo) {
      try {
        scroller.scrollTo({ top: targetTop, behavior: "instant" });
        return;
      } catch {}
    }
    scroller.scrollTop = targetTop;
  };

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (activeScrollGuardByBox.get(arrowScrollbox) === cleanup) {
      activeScrollGuardByBox.delete(arrowScrollbox);
    }
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (pendingRafId) {
      cancelAnimFrame(pendingRafId);
      pendingRafId = 0;
    }
    for (const evt of USER_SCROLL_EVENTS) {
      eventTarget.removeEventListener?.(evt, onUserScroll, USER_SCROLL_LISTENER_OPTS);
    }
  };

  const onUserScroll = () => {
    userCancelled = true;
    cleanup();
  };

  activeScrollGuardByBox.set(arrowScrollbox, cleanup);
  for (const evt of USER_SCROLL_EVENTS) {
    eventTarget.addEventListener?.(evt, onUserScroll, USER_SCROLL_LISTENER_OPTS);
  }

  snapTop();

  const win = globalThis.window;
  const browser = win?.gBrowser || globalThis.gBrowser;
  const pending = [];

  const bgPromise = browser?.tabContainer?._backgroundTabScrollPromise;
  if (bgPromise?.then) {
    pending.push(
      Promise.resolve(bgPromise).then(
        () => {
          if (!userCancelled && !cleanedUp) snapTop();
        },
        () => {},
      ),
    );
  }

  if (win?.promiseDocumentFlushed) {
    try {
      const flushPromise = win.promiseDocumentFlushed(() => {});
      if (flushPromise?.then) {
        pending.push(
          Promise.resolve(flushPromise).then(
            () => {
              if (!userCancelled && !cleanedUp) snapTop();
            },
            () => {},
          ),
        );
      }
    } catch {}
  }

  const hasRaf = Boolean(win?.requestAnimationFrame || globalThis.requestAnimationFrame);

  if (pending.length === 0 && !hasRaf) {
    cleanup();
    return;
  }

  const guardTimeoutMs =
    Number(opts?.guardTimeoutMs) > 0 ? Number(opts.guardTimeoutMs) : SCROLL_GUARD_TIMEOUT_MS;
  fallbackTimer = setTimeout(cleanup, guardTimeoutMs);
  fallbackTimer?.unref?.();

  Promise.all(pending).then(() => {
    if (userCancelled || cleanedUp) return;
    snapTop();
    if (!hasRaf) {
      cleanup();
      return;
    }
    try {
      pendingRafId = requestAnimFrame(() => {
        pendingRafId = 0;
        if (userCancelled || cleanedUp) return;
        snapTop();
        cleanup();
      });
      if (!pendingRafId) cleanup();
    } catch {
      cleanup();
    }
  });
}

const buttonXul = () => `
  <toolbarbutton
    id="${CONFIG.BUTTON_ID}"
    command="${CONFIG.COMMAND_ID}"
    tooltiptext="${DEFAULT_WAND_TOOLTIP}">
    <hbox class="toolbarbutton-box" align="center">
      ${WAND_ICON_SVG}
      ${STOP_ICON_SVG}
      ${PROGRESS_RING_SVG}
    </hbox>
  </toolbarbutton>
`;

const clearProgressFromElement = (el, removeThinking) => {
  if (!el) return;
  if (removeThinking) el.classList?.remove?.(THINKING_CLASS);
  for (const attr of PROGRESS_ATTRS) el.removeAttribute?.(attr);
  for (const prop of PROGRESS_VARS) el.style?.removeProperty?.(prop);
};

const applyProgressToElement = (el, normalized, addThinking) => {
  if (!el) return;
  if (addThinking) el.classList?.add?.(THINKING_CLASS);
  el.setAttribute?.(PROGRESS_STYLE_ATTR, normalized.style);
  el.setAttribute?.("data-zao-progress-state", normalized.indeterminate ? "indeterminate" : "determinate");
  el.style?.setProperty?.("--zao-progress-pct", normalized.pct);
  el.style?.setProperty?.("--zao-progress-ratio", String(normalized.ratio));
  el.style?.setProperty?.("--zao-progress-color", normalized.color);
};

const clearProgressState = (btn, sep) => {
  clearProgressFromElement(btn, true);
  clearProgressFromElement(sep, false);
  if (!btn) return;
  btn.setAttribute?.("tooltiptext", DEFAULT_WAND_TOOLTIP);
  btn.setAttribute?.(ARIA_LABEL_ATTR, DEFAULT_WAND_TOOLTIP);
  btn.removeAttribute?.("aria-busy");
};

const applyProgressState = (btn, sep, normalized) => {
  if (!btn) return;
  applyProgressToElement(btn, normalized, true);
  applyProgressToElement(sep, normalized, false);
  btn.setAttribute?.("tooltiptext", normalized.tooltip);
  btn.setAttribute?.(ARIA_LABEL_ATTR, normalized.tooltip);
  btn.setAttribute?.("aria-busy", "true");
};

const findActiveProgressForSeparator = (separator) => {
  let node = separator;
  while (node) {
    if (activeProgressByWorkspace.has(node)) return activeProgressByWorkspace.get(node);
    const parent = node.parentElement || node.parentNode || null;
    if (parent === node) break;
    node = parent;
  }
  return null;
};

const normalizeProgressState = (state) => {
  const style = isValidProgressStyle(state.style) ? state.style : getProgressStyle();
  const rawColor = typeof state.color === "string" ? state.color.trim() : "";
  const color = isValidHex(rawColor) ? rawColor : getProgressColor();
  const indeterminate =
    state.indeterminate === undefined && state.ratio === undefined
      ? true
      : Boolean(state.indeterminate);
  const rawRatio = Number(state.ratio);
  const ratio = indeterminate || !Number.isFinite(rawRatio) ? 0 : Math.min(1, Math.max(0, rawRatio));
  const pct = `${Math.round(ratio * 100)}%`;
  const tooltip =
    typeof state.tooltip === "string" && state.tooltip.trim() ? state.tooltip : DEFAULT_WAND_TOOLTIP;
  return { active: true, style, color, indeterminate, ratio, pct, tooltip };
};

/**
 * Look up the wand toolbar button inside a workspace element, or null if absent.
 */
export const getWorkspaceWandButton = (workspaceEl) =>
  workspaceEl?.querySelector?.(BUTTON_SELECTOR) || null;

/**
 * Update the wand button and its separator with active or idle progress state
 * scoped to `workspaceEl`. Normalizes `workspaceEl` to its enclosing
 * `zen-workspace` element so parent and inner-section callers share one WeakMap
 * entry, and clears separator state even if the wand button is transiently absent.
 */
export const setWandProgressState = (workspaceEl, state) => {
  if (!workspaceEl) return;

  const ownerEl = workspaceEl.closest?.("zen-workspace") || workspaceEl;
  const btn = getWorkspaceWandButton(workspaceEl);
  const sep = btn
    ? btn.closest?.(SEPARATOR_SELECTOR) || null
    : workspaceEl.querySelector?.(SEPARATOR_SELECTOR) || null;

  if (!state || !state.active) {
    activeProgressByWorkspace.delete(ownerEl);
    clearProgressState(btn, sep);
    return;
  }

  const normalized = normalizeProgressState(state);
  activeProgressByWorkspace.set(ownerEl, normalized);
  applyProgressState(btn, sep, normalized);
};

const ensureOrganizeButton = (separator) => {
  if (!separator) return;
  let button = separator.querySelector(BUTTON_SELECTOR);
  if (!button) {
    try {
      // Position before the native clear button if it exists (matches Tidy Tabs).
      const nativeClearButton = separator.querySelector(
        ".zen-workspace-close-unpinned-tabs-button"
      );

      const buttonFragment = window.MozXULElement.parseXULToFragment(buttonXul());
      button = buttonFragment.firstChild;
      if (nativeClearButton) {
        separator.insertBefore(button, nativeClearButton);
      } else {
        separator.appendChild(button);
      }
    } catch (e) {
      console.error(`${LOG} ensureOrganizeButton error:`, e);
      return;
    }
  }

  const active = findActiveProgressForSeparator(separator);
  if (active && button) {
    applyProgressState(button, separator, active);
  } else if (
    button &&
    (button.hasAttribute?.(PROGRESS_STYLE_ATTR) || separator.hasAttribute?.(PROGRESS_STYLE_ATTR))
  ) {
    clearProgressState(button, separator);
  }
};

export const addButtonToAllSeparators = () => {
  const separators = domCache.getSeparators();
  if (separators.length > 0) {
    separators.forEach(ensureOrganizeButton);
  } else {
    const periphery = document.querySelector("#tabbrowser-arrowscrollbox-periphery");
    if (periphery && !periphery.querySelector(BUTTON_SELECTOR)) {
      ensureOrganizeButton(periphery);
    }
  }
};

export const setupCommand = () => {
  const zenCommands = domCache.getCommandSet();
  if (!zenCommands) return;

  if (!zenCommands.querySelector(`#${CONFIG.COMMAND_ID}`)) {
    try {
      const cmd = window.MozXULElement.parseXULToFragment(
        `<command id="${CONFIG.COMMAND_ID}"/>`
      ).firstChild;
      zenCommands.appendChild(cmd);
    } catch (e) {
      console.error(`${LOG} command create error:`, e);
    }
  }

  // DOM-expando guard rather than a module-level flag — a module re-import
  // (during dev) would reset a module variable, accumulating listeners. The
  // expando survives module reloads because it's pinned to the DOM element.
  if (!zenCommands._zaoCommandListener) {
    const listener = (event) => {
      if (event.target.id === CONFIG.COMMAND_ID) handleOrganizeClick();
    };
    zenCommands.addEventListener("command", listener);
    zenCommands._zaoCommandListener = listener;
  }
};

// Re-inject the tidy button on workspace changes (the separator element changes per workspace).
export const setupWorkspaceHooks = () => {
  if (typeof window.gZenWorkspaces === "undefined") return; // dupe:allow JS typeof operator tag
  // Guard against double-install: dev reloads of the entry script would
  // otherwise stack our wrappers, doubling the calls per workspace switch.
  if (window.gZenWorkspaces._zaoHooksInstalled) return;
  window.gZenWorkspaces._zaoHooksInstalled = true;

  const originalOnTabBrowserInserted = window.gZenWorkspaces.onTabBrowserInserted;
  const originalUpdateTabsContainers = window.gZenWorkspaces.updateTabsContainers;

  window.gZenWorkspaces.onTabBrowserInserted = function (event) {
    if (typeof originalOnTabBrowserInserted === "function") { // dupe:allow JS typeof operator tag
      try {
        originalOnTabBrowserInserted.call(window.gZenWorkspaces, event);
      } catch (e) {
        console.error(`${LOG} hook onTabBrowserInserted error:`, e);
      }
    }
    domCache.invalidate();
    addButtonToAllSeparators();
  };

  window.gZenWorkspaces.updateTabsContainers = function (...args) {
    if (typeof originalUpdateTabsContainers === "function") { // dupe:allow JS typeof operator tag
      try {
        originalUpdateTabsContainers.apply(window.gZenWorkspaces, args);
      } catch (e) {
        console.error(`${LOG} hook updateTabsContainers error:`, e);
      }
    }
    domCache.invalidate();
    addButtonToAllSeparators();
  };
};
