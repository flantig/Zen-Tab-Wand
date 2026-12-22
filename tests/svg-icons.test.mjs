import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import { SVG_NS, svgIcon } from "../modules/svg-icons.mjs";

const makeNode = (ns, tag) => ({
  ns,
  tag,
  attrs: new Map(),
  children: [],
  setAttribute(name, value) {
    this.attrs.set(name, String(value));
  },
  appendChild(child) {
    this.children.push(child);
    return child;
  },
});

const originalDocument = globalThis.document;
afterEach(() => {
  globalThis.document = originalDocument;
});

describe("svgIcon", () => {
  it("builds decorative stroke icons in the SVG namespace", () => {
    globalThis.document = { createElementNS: makeNode };
    for (const name of ["x", "plus", "chev", "diamond", "folder"]) {
      const svg = svgIcon(name);
      assert.equal(svg.ns, SVG_NS);
      assert.equal(svg.attrs.get("class"), "zao-ic");
      assert.equal(svg.attrs.get("aria-hidden"), "true");
      assert.equal(svg.children.length, 1);
      assert.equal(svg.children[0].tag, "path");
      assert.ok(svg.children[0].attrs.get("d"));
    }
  });

  it("builds the grip as a 2x3 grid of filled dots", () => {
    globalThis.document = { createElementNS: makeNode };
    const svg = svgIcon("grip");
    assert.equal(svg.attrs.get("class"), "zao-ic zao-ic-fill");
    assert.equal(svg.children.length, 6);
    const xs = new Set(svg.children.map((dot) => dot.attrs.get("cx")));
    const ys = new Set(svg.children.map((dot) => dot.attrs.get("cy")));
    assert.equal(xs.size, 2);
    assert.equal(ys.size, 3);
    assert.equal(new Set(svg.children.map((dot) => dot.attrs.get("r"))).size, 1);
  });

  it("rejects unknown icon names", () => {
    globalThis.document = { createElementNS: makeNode };
    assert.throws(() => svgIcon("nope"), /unknown icon/);
  });
});
