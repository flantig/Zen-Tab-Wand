// Inspects Zen chrome and Zen Tab Wand button state without mutating the DOM.
// Returns opacity as null when the wand SVG is missing or its computed opacity is non-finite.
const sep = document.querySelector(".pinned-tabs-container-separator");
const sepLine = sep ? sep.querySelector("toolbarseparator") : null;
const sepAfterTarget = sepLine || sep;
const btn = sep ? sep.querySelector("#tab-wand-button") : null;
const box = btn ? btn.querySelector(".toolbarbutton-box") : null;
const svg = btn ? (btn.querySelector("svg.zao-wand-icon") || btn.querySelector("svg")) : null;
const stopIcon = btn ? btn.querySelector(".zao-stop-icon") : null;
const stopRectEl = btn ? (btn.querySelector(".zao-stop-icon rect") || stopIcon) : null;
const ring = btn ? btn.querySelector(".zao-progress-ring") : null;
const ringArc = btn ? btn.querySelector(".zao-progress-ring-arc") : null;
const toolbox = document.querySelector("#navigator-toolbox");

const rectOf = (el) => {
  if (!el) return { x: 0, y: 0, width: 0, height: 0 };
  const r = el.getBoundingClientRect();
  return { x: r.x, y: r.y, width: r.width, height: r.height };
};

const runningAnims = (target, pseudoElement = null) => {
  const out = [];
  if (!target || !document.getAnimations) return out;
  for (const a of document.getAnimations({ subtree: true })) {
    if (!a.effect || a.effect.target !== target || a.playState !== "running") continue;
    if ((a.effect.pseudoElement || null) !== pseudoElement) continue;
    out.push(a.animationName || a.id || "unnamed");
  }
  return out;
};

const getBoolPref = (name, fallback) => {
  try {
    return Services.prefs.getBoolPref(name, fallback);
  } catch (_) {
    return fallback;
  }
};

const parseNum = (val) => {
  const n = Number.parseFloat(val);
  return Number.isFinite(n) ? n : null;
};

const btnStyle = btn ? getComputedStyle(btn) : null;
const svgStyle = svg ? getComputedStyle(svg) : null;
const stopStyle = stopIcon ? getComputedStyle(stopIcon) : null;
const ringStyle = ring ? getComputedStyle(ring) : null;
const ringArcStyle = ringArc ? getComputedStyle(ringArc) : null;
const sepAfterStyle = sepAfterTarget ? getComputedStyle(sepAfterTarget, "::after") : null;

const rawOpacity = svgStyle ? parseNum(svgStyle.opacity) : null;
const rawStopOpacity = stopStyle ? parseNum(stopStyle.opacity) : null;
const rawRingOpacity = ringStyle ? parseNum(ringStyle.opacity) : null;

return {
  ready: Boolean(window.gBrowser && window.gZenWorkspaces && sep && btn && svg),
  hasGBrowser: Boolean(window.gBrowser),
  hasWorkspaces: Boolean(window.gZenWorkspaces),
  hasSeparator: Boolean(sep),
  hasButton: Boolean(btn),
  hasSVG: Boolean(svg),
  opacity: rawOpacity,
  backgroundSize: btnStyle ? btnStyle.backgroundSize : "",
  implicitHover: toolbox ? (toolbox.getAttribute("zen-has-implicit-hover") || "") : "",
  animations: runningAnims(svg),
  toolboxRect: rectOf(toolbox),
  buttonRect: rectOf(btn),
  boxRect: rectOf(box),
  wandIconRect: rectOf(svg),
  stopRect: rectOf(stopRectEl),
  ringRect: rectOf(ring),
  separatorRect: rectOf(sep),
  separatorLineRect: rectOf(sepLine),
  readyState: document.readyState,
  windowWidth: window.innerWidth,
  windowHeight: window.innerHeight,
  showClearTabsPref: getBoolPref("zen.view.show-clear-tabs-button", false),
  allowUnsafeJSPref: getBoolPref("sine.allow-unsafe-js", false),
  modsDisableAllPref: getBoolPref("sine.mods.disable-all", false),
  progressStyle: btn ? (btn.getAttribute("data-zao-progress-style") || "") : "",
  progressState: btn ? (btn.getAttribute("data-zao-progress-state") || "") : "",
  progressPct: btn ? btn.style.getPropertyValue("--zao-progress-pct").trim() : "",
  progressRatio: btn ? btn.style.getPropertyValue("--zao-progress-ratio").trim() : "",
  progressColor: btn ? btn.style.getPropertyValue("--zao-progress-color").trim() : "",
  hovered: btn ? btn.matches(":hover") : false,
  buttonColor: btnStyle ? btnStyle.color : "",
  buttonBackgroundColor: btnStyle ? btnStyle.backgroundColor : "",
  wandDisplay: svgStyle ? svgStyle.display : "",
  stopDisplay: stopStyle ? stopStyle.display : "",
  stopOpacity: rawStopOpacity,
  stopColor: stopStyle ? stopStyle.color : "",
  ringDisplay: ringStyle ? ringStyle.display : "",
  ringOpacity: rawRingOpacity,
  ringArcStroke: ringArcStyle ? ringArcStyle.stroke : "",
  ringArcOffset: ringArcStyle ? parseNum(ringArcStyle.strokeDashoffset) : null,
  ringAnimations: runningAnims(ring),
  separatorAnimations: runningAnims(sepAfterTarget, "::after"),
  separatorAfterContent: sepAfterStyle ? sepAfterStyle.content : "",
  separatorAfterWidth: sepAfterStyle ? sepAfterStyle.width : "",
};
