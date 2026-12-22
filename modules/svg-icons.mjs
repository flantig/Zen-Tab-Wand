// Zen Tab Wand inline SVG icons (x, plus, chevron, grip, diamond, folder). Used instead of text
// glyphs (×, +, ▾, ⋮⋮, ◇) because SVG boxes center exactly inside flex buttons, while
// glyph ink sits off-center in most fonts.

export const SVG_NS = "http://www.w3.org/2000/svg";

// Stroke icons are a single path; "grip" is a 2x3 grid of filled dots (cx, cy, r).
const ICON_PATHS = {
  x: "M18 6L6 18M6 6l12 12",
  plus: "M12 5v14M5 12h14",
  chev: "M6 9l6 6 6-6",
  diamond: "M12 4.5l7.5 7.5-7.5 7.5L4.5 12z",
  memo: "M12 4H5v16h14v-7M8 9h4m-4 4h1m2 3 1-4 7-7 3 3-7 7z",
  one: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM10 10l2-2v8m-2 0h4",
  broom: "M14 13l6-9m-7 8 4 3-4 6-8-5 6-5 2 1Zm-4 3-2 3m5-1-2 3",
  wrench: "M14 7a5 5 0 0 0-6 6l-5 5a2 2 0 0 0 3 3l5-5a5 5 0 0 0 6-6l-3 3-3-3 3-3Z",
  brain: "M12 5v14M12 6C9 2 5 4 5 8c-3 1-3 5 0 6-1 3 2 6 5 5 1 2 2 1 2 0 1 2 3 2 4 0 3 0 5-3 3-5 3-2 2-5-1-6 0-4-4-6-6-2M5 8c0 2 1 3 3 3m-3 3c2-1 4 0 4 2m9-8c0 2-1 3-3 3m4 3c-2-1-4 0-4 2",
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
};

const GRIP_DOTS = [
  [9, 6],
  [15, 6],
  [9, 12],
  [15, 12],
  [9, 18],
  [15, 18],
];

const GRIP_RADIUS = 1.5;

/**
 * Builds a decorative `<svg class="zao-ic">` for `name` ("x" | "plus" | "chev" |
 * "diamond" | "folder" | "grip" | "memo" | "one" | "broom" | "wrench" | "brain"). It inherits `currentColor`; size comes from the `.zao-ic` CSS
 * rule (override per context with --zao-ic-size). "grip" gets the extra `zao-ic-fill`
 * class so CSS fills the dots instead of stroking. Throws on unknown names.
 */
export const svgIcon = (name) => {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");

  if (name === "grip") {
    svg.setAttribute("class", "zao-ic zao-ic-fill");
    for (const [cx, cy] of GRIP_DOTS) {
      const dot = document.createElementNS(SVG_NS, "circle");
      dot.setAttribute("cx", String(cx));
      dot.setAttribute("cy", String(cy));
      dot.setAttribute("r", String(GRIP_RADIUS));
      svg.appendChild(dot);
    }
    return svg;
  }

  const d = ICON_PATHS[name];
  if (!d) throw new Error(`unknown icon: ${name}`);
  svg.setAttribute("class", "zao-ic");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", d);
  svg.appendChild(path);
  return svg;
};
