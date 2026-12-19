// Inspects Zen chrome and Zen Tab Wand button state without mutating the DOM.
// Returns opacity as null when the SVG is missing or its computed opacity is non-finite.
const sep = document.querySelector(".pinned-tabs-container-separator");
const btn = sep ? sep.querySelector("#tab-wand-button") : null;
const svg = btn ? btn.querySelector("svg") : null;
const toolbox = document.querySelector("#navigator-toolbox");

const rectOf = (el) => {
  if (!el) return { x: 0, y: 0, width: 0, height: 0 };
  const r = el.getBoundingClientRect();
  return { x: r.x, y: r.y, width: r.width, height: r.height };
};

const anims = [];
if (svg && document.getAnimations) {
  for (const a of document.getAnimations({ subtree: true })) {
    if (a.effect && a.effect.target === svg && a.playState === "running") {
      anims.push(a.animationName || a.id || "unnamed");
    }
  }
}

const getBoolPref = (name, fallback) => {
  try {
    return Services.prefs.getBoolPref(name, fallback);
  } catch (_) {
    return fallback;
  }
};

const rawOpacity = svg ? Number.parseFloat(getComputedStyle(svg).opacity) : NaN;

return {
  ready: Boolean(window.gBrowser && window.gZenWorkspaces && sep && btn && svg),
  hasGBrowser: Boolean(window.gBrowser),
  hasWorkspaces: Boolean(window.gZenWorkspaces),
  hasSeparator: Boolean(sep),
  hasButton: Boolean(btn),
  hasSVG: Boolean(svg),
  opacity: Number.isFinite(rawOpacity) ? rawOpacity : null,
  backgroundSize: btn ? getComputedStyle(btn).backgroundSize : "",
  implicitHover: toolbox ? (toolbox.getAttribute("zen-has-implicit-hover") || "") : "",
  animations: anims,
  toolboxRect: rectOf(toolbox),
  buttonRect: rectOf(btn),
  readyState: document.readyState,
  windowWidth: window.innerWidth,
  windowHeight: window.innerHeight,
  showClearTabsPref: getBoolPref("zen.view.show-clear-tabs-button", false),
  allowUnsafeJSPref: getBoolPref("sine.allow-unsafe-js", false),
  modsDisableAllPref: getBoolPref("sine.mods.disable-all", false),
};
