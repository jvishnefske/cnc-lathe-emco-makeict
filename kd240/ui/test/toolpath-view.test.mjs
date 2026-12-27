// node --test test/*.test.mjs — the toolpath view itself (ToolpathView):
// how the pointer, the wheel and a double click move the view, which
// segments count as done as the run advances, and what render() draws for a
// backplot, the predicted tool and the simulator's true position. The canvas
// is a stand-in that records every 2D-context call, so the tests read what
// would have been drawn rather than pixels.
import test from "node:test";
import assert from "node:assert/strict";
import { ToolpathView, fitView, screenToWorld } from "../toolpath.js";

// The colours render() uses, as toolpath.js names them.
const FEED_DONE = "#5ad06e";
const FEED_PENDING = "#3f7fbf";
const RAPID_PENDING = "rgba(122, 143, 163, 0.55)";
const THREAD_DONE = "#c79af0";
const TOOL = "#ffb020";
const TRUTH = "#ff4136";

class FakeContext {
  constructor() {
    this.calls = [];
    this.state = { strokeStyle: null, fillStyle: null, lineWidth: 1, globalAlpha: 1, dash: [], font: "" };
    this.stack = [];
  }
  record(name, args) {
    this.calls.push({ name, args, ...structuredClone(this.state) });
  }
  set strokeStyle(v) {
    this.state.strokeStyle = v;
  }
  get strokeStyle() {
    return this.state.strokeStyle;
  }
  set fillStyle(v) {
    this.state.fillStyle = v;
  }
  get fillStyle() {
    return this.state.fillStyle;
  }
  set lineWidth(v) {
    this.state.lineWidth = v;
  }
  get lineWidth() {
    return this.state.lineWidth;
  }
  set globalAlpha(v) {
    this.state.globalAlpha = v;
  }
  get globalAlpha() {
    return this.state.globalAlpha;
  }
  set font(v) {
    this.state.font = v;
  }
  get font() {
    return this.state.font;
  }
  setLineDash(d) {
    this.state.dash = [...d];
  }
  save() {
    this.stack.push(structuredClone(this.state));
    this.record("save", []);
  }
  restore() {
    this.state = this.stack.pop();
    this.record("restore", []);
  }
}
for (const name of ["scale", "fillRect", "beginPath", "moveTo", "lineTo", "closePath", "stroke", "fill", "fillText"]) {
  FakeContext.prototype[name] = function (...args) {
    this.record(name, args);
  };
}

class FakeCanvas {
  constructor(w = 400, h = 200) {
    this.clientWidth = w;
    this.clientHeight = h;
    this.width = 0;
    this.height = 0;
    this.ctx = new FakeContext();
    this.listeners = {};
    this.captured = [];
  }
  getContext(kind) {
    assert.equal(kind, "2d");
    return this.ctx;
  }
  addEventListener(type, fn, opts) {
    this.listeners[type] = { fn, opts };
  }
  setPointerCapture(id) {
    this.captured.push(id);
  }
  fire(type, event = {}) {
    this.listeners[type].fn(event);
  }
}

const feed = (line, z0, x0, z1, x1) => ({ kind: "feed", line, z0, x0, z1, x1 });
const backplot = {
  segments: [
    { kind: "rapid", line: 0, z0: 5, x0: 20, z1: 0, x1: 10 },
    feed(1, 0, 10, -30, 10),
    { kind: "arc", line: 2, z0: -30, x0: 10, z1: -35, x1: 15, cz: -30, cx: 15, ccw: false },
    { kind: "thread", line: 3, z0: -35, x0: 15, z1: -60, x1: 15 },
  ],
  bounds: { zMin: -60, zMax: 5, xMin: 0, xMax: 20 },
};

// The strokes render() made, each with the style it was drawn in.
const strokes = (ctx) => ctx.calls.filter((c) => c.name === "stroke");

test("a drag pans the view by the distance the pointer moved, in mm", () => {
  const canvas = new FakeCanvas();
  const view = new ToolpathView(canvas);
  view.view = { pxPerMm: 2, zCenter: 0, xCenter: 0 };
  canvas.fire("pointermove", { offsetX: 50, offsetY: 50 }); // no button down: nothing moves
  assert.deepEqual(view.view, { pxPerMm: 2, zCenter: 0, xCenter: 0 });
  canvas.fire("pointerdown", { offsetX: 100, offsetY: 100, pointerId: 7 });
  assert.deepEqual(canvas.captured, [7]);
  canvas.fire("pointermove", { offsetX: 120, offsetY: 90 });
  // Dragging right moves the world left (Z decreases); dragging up lowers X.
  assert.deepEqual(view.view, { pxPerMm: 2, zCenter: -10, xCenter: -5 });
  canvas.fire("pointerup", {});
  canvas.fire("pointermove", { offsetX: 300, offsetY: 300 });
  assert.deepEqual(view.view, { pxPerMm: 2, zCenter: -10, xCenter: -5 });
  canvas.fire("pointerdown", { offsetX: 0, offsetY: 0, pointerId: 8 });
  canvas.fire("pointercancel", {});
  canvas.fire("pointermove", { offsetX: 40, offsetY: 0 });
  assert.equal(view.view.zCenter, -10, "a cancelled drag ends like a released one");
});

test("the wheel zooms about the point under the pointer and is not passive", () => {
  const canvas = new FakeCanvas(400, 200);
  const view = new ToolpathView(canvas);
  assert.deepEqual(canvas.listeners.wheel.opts, { passive: false });
  view.view = { pxPerMm: 4, zCenter: -40, xCenter: 0 };
  const under = screenToWorld(300, 50, view.view, 400, 200);
  let prevented = false;
  canvas.fire("wheel", { deltaY: -200, offsetX: 300, offsetY: 50, preventDefault: () => (prevented = true) });
  assert.ok(prevented, "the page must not scroll under the view");
  assert.ok(view.view.pxPerMm > 4, "wheel up zooms in");
  const after = screenToWorld(300, 50, view.view, 400, 200);
  assert.ok(Math.abs(after.z - under.z) < 1e-9 && Math.abs(after.x - under.x) < 1e-9);
});

test("a double click fits the backplot, or a default stock when there is none", () => {
  const canvas = new FakeCanvas(400, 200);
  const view = new ToolpathView(canvas);
  canvas.fire("dblclick");
  assert.deepEqual(view.view, fitView({ xMin: 0, xMax: 25, zMin: -80, zMax: 5 }, 400, 200));
  view.setBackplot(backplot);
  canvas.fire("dblclick");
  assert.deepEqual(view.view, fitView(backplot.bounds, 400, 200));
  assert.equal(view.needFit, false);
  // Bounds of an empty program (infinite) fall back to the default stock.
  view.setBackplot({ segments: [], bounds: { zMin: Infinity, zMax: -Infinity, xMin: 0, xMax: 0 } });
  view.fit();
  assert.deepEqual(view.view, fitView({ xMin: 0, xMax: 25, zMin: -80, zMax: 5 }, 400, 200));
});

test("a view with no size neither fits nor draws", () => {
  const canvas = new FakeCanvas(0, 0);
  const view = new ToolpathView(canvas);
  const before = { ...view.view };
  view.fit();
  view.render();
  assert.deepEqual(view.view, before);
  assert.equal(view.needFit, true);
  assert.equal(canvas.ctx.calls.length, 0);
});

test("lines before the current one count as done; a finished run marks all of them", () => {
  const view = new ToolpathView(new FakeCanvas());
  view.setBackplot(backplot);
  assert.equal(view.executedThrough, -1);
  view.update(null, null, 2, true);
  assert.equal(view.executedThrough, 1);
  view.update(null, null, 1, true); // a line number going back never un-does a line
  assert.equal(view.executedThrough, 1);
  view.update(null, null, -1, false); // stopped short: what ran stays as it was
  assert.equal(view.executedThrough, 1);
  view.update(null, null, 3, true);
  view.update(null, null, -1, false); // ended after the second-to-last line: the run is complete
  assert.equal(view.executedThrough, 3);
  view.setBackplot(backplot); // a new program starts undone
  assert.equal(view.executedThrough, -1);
  view.update(null, null, -1, false);
  assert.equal(view.executedThrough, -1);
});

test("render sizes the canvas for the pixel ratio and draws done and pending segments in their colours", () => {
  globalThis.devicePixelRatio = 2;
  try {
    const canvas = new FakeCanvas(400, 200);
    const view = new ToolpathView(canvas);
    view.setBackplot(backplot);
    view.update({ zMm: -30, xRadiusMm: 10 }, null, 2, true);
    view.render();
    assert.equal(canvas.width, 800);
    assert.equal(canvas.height, 400);
    const ctx = canvas.ctx;
    assert.deepEqual(ctx.calls.find((c) => c.name === "scale").args, [2, 2]);
    assert.deepEqual(ctx.calls.find((c) => c.name === "fillRect").args, [0, 0, 400, 200]);
    assert.deepEqual(view.view, fitView(backplot.bounds, 400, 200), "the first render fits");

    const segs = strokes(ctx).filter((c) => [FEED_DONE, FEED_PENDING, RAPID_PENDING, THREAD_DONE, "#9a6fd0", "rgba(180, 200, 150, 0.5)"].includes(c.strokeStyle));
    // Four segments, drawn twice: mirrored (faint) then the profile itself.
    assert.equal(segs.length, 8);
    assert.deepEqual(segs.slice(0, 4).map((c) => c.globalAlpha), [0.35, 0.35, 0.35, 0.35]);
    assert.deepEqual(segs.slice(4).map((c) => c.globalAlpha), [1, 1, 1, 1]);
    const profile = segs.slice(4);
    assert.equal(profile[0].strokeStyle, "rgba(180, 200, 150, 0.5)", "line 0 (rapid) is done");
    assert.deepEqual(profile[0].dash, [5, 5]);
    assert.equal(profile[1].strokeStyle, FEED_DONE, "line 1 is done");
    assert.equal(profile[1].lineWidth, 1.75);
    assert.equal(profile[2].strokeStyle, FEED_PENDING, "the arc on line 2 is the one running");
    assert.equal(profile[2].lineWidth, 2.5);
    assert.equal(profile[3].strokeStyle, "#9a6fd0", "the thread on line 3 is still pending");
    assert.deepEqual(profile[3].dash, [8, 2, 2, 2]);

    // The tool marker is filled at the DRO position; no truth marker without a truth.
    const fills = ctx.calls.filter((c) => c.name === "fill");
    assert.equal(fills.length, 1);
    assert.equal(fills[0].fillStyle, TOOL);
    assert.equal(strokes(ctx).filter((c) => c.strokeStyle === TRUTH).length, 0);
    // A second render at the same size leaves the canvas alone.
    canvas.width = 800;
    view.render();
    assert.equal(canvas.width, 800);
  } finally {
    delete globalThis.devicePixelRatio;
  }
});

test("the true position is marked only when it differs from the predicted one", () => {
  const canvas = new FakeCanvas(400, 200);
  const view = new ToolpathView(canvas);
  view.update({ zMm: -10, xRadiusMm: 5 }, { zMm: -10.001, xRadiusMm: 5 }, -1, false);
  view.render();
  assert.equal(strokes(canvas.ctx).filter((c) => c.strokeStyle === TRUTH).length, 0);
  canvas.ctx.calls = [];
  view.update({ zMm: -10, xRadiusMm: 5 }, { zMm: -12, xRadiusMm: 5 }, -1, false);
  view.render();
  assert.equal(strokes(canvas.ctx).filter((c) => c.strokeStyle === TRUTH).length, 1);
});

test("grid labels and the scale bar name round distances in mm", () => {
  const canvas = new FakeCanvas(400, 200);
  const view = new ToolpathView(canvas);
  view.needFit = false;
  view.view = { pxPerMm: 4, zCenter: -40, xCenter: 0 };
  view.render();
  const texts = canvas.ctx.calls.filter((c) => c.name === "fillText").map((c) => c.args[0]);
  // 80 px at 4 px/mm is 20 mm: labels every 20 mm across Z -90..10.
  assert.deepEqual(texts.filter((t) => t.startsWith("Z")), ["Z-80", "Z-60", "Z-40", "Z-20", "Z0"]);
  assert.ok(texts.includes("20 mm"));
  assert.ok(texts.includes("℄"), "the centreline is in view and labelled");
  // Panned far from the axis, the centreline is not drawn.
  canvas.ctx.calls = [];
  view.view = { pxPerMm: 4, zCenter: -40, xCenter: 500 };
  view.render();
  assert.ok(!canvas.ctx.calls.some((c) => c.name === "fillText" && c.args[0] === "℄"));
  // Zoomed in, the labels keep one or two decimals.
  canvas.ctx.calls = [];
  view.view = { pxPerMm: 400, zCenter: 0.3, xCenter: 0 };
  view.render();
  const fine = canvas.ctx.calls.filter((c) => c.name === "fillText").map((c) => c.args[0]);
  assert.ok(fine.includes("0.2 mm"), fine.join(" "));
  canvas.ctx.calls = [];
  view.view = { pxPerMm: 0.5, zCenter: -100, xCenter: 0 };
  view.render();
  const coarse = canvas.ctx.calls.filter((c) => c.name === "fillText").map((c) => c.args[0]);
  assert.ok(coarse.includes("200 mm"), coarse.join(" "));
});
