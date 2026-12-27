/**
 * The toolpath view (ToolpathView) on a stand-in canvas that records every
 * 2D-context call: how the pointer, the wheel and a double click move the
 * view, how the stock (or its absence) decides the fitted view, which
 * segments count as done as a run advances, and what render() draws: the
 * stock and chuck, the profile and its mirror image, the tool marker, the
 * grid labels and the scale bar.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolpathView } from "../src/ui/toolpath";
import { fitView, screenToWorld, type View } from "../src/ui/plotMath";
import type { Backplot, Dro, StockSpec } from "../src/core/types";

type Call = { name: string; args: unknown[]; strokeStyle: unknown; fillStyle: unknown; lineWidth: number; globalAlpha: number; dash: number[] };

class FakeContext {
  calls: Call[] = [];
  strokeStyle: unknown = null;
  fillStyle: unknown = null;
  lineWidth = 1;
  globalAlpha = 1;
  font = "";
  private dash: number[] = [];
  private stack: Array<Pick<FakeContext, "strokeStyle" | "fillStyle" | "lineWidth" | "globalAlpha"> & { dash: number[] }> = [];
  private record(name: string, args: unknown[]) {
    this.calls.push({
      name,
      args,
      strokeStyle: this.strokeStyle,
      fillStyle: this.fillStyle,
      lineWidth: this.lineWidth,
      globalAlpha: this.globalAlpha,
      dash: [...this.dash],
    });
  }
  setLineDash(d: number[]) {
    this.dash = [...d];
  }
  save() {
    this.stack.push({ strokeStyle: this.strokeStyle, fillStyle: this.fillStyle, lineWidth: this.lineWidth, globalAlpha: this.globalAlpha, dash: this.dash });
    this.record("save", []);
  }
  restore() {
    const s = this.stack.pop()!;
    Object.assign(this, { strokeStyle: s.strokeStyle, fillStyle: s.fillStyle, lineWidth: s.lineWidth, globalAlpha: s.globalAlpha });
    this.dash = s.dash;
    this.record("restore", []);
  }
}
for (const name of ["scale", "fillRect", "strokeRect", "rect", "clip", "beginPath", "moveTo", "lineTo", "closePath", "stroke", "fill", "fillText"]) {
  (FakeContext.prototype as unknown as Record<string, (...a: unknown[]) => void>)[name] = function (this: FakeContext, ...args: unknown[]) {
    (this as unknown as { record: (n: string, a: unknown[]) => void }).record(name, args);
  };
}

type Listener = { fn: (e: unknown) => void; opts?: unknown };

class FakeCanvas {
  width = 0;
  height = 0;
  ctx = new FakeContext();
  listeners: Record<string, Listener> = {};
  captured: number[] = [];
  noContext = false;
  constructor(
    public clientWidth = 400,
    public clientHeight = 200,
  ) {}
  getContext(kind: string) {
    expect(kind).toBe("2d");
    return this.noContext ? null : this.ctx;
  }
  addEventListener(type: string, fn: (e: unknown) => void, opts?: unknown) {
    this.listeners[type] = { fn, opts };
  }
  setPointerCapture(id: number) {
    this.captured.push(id);
  }
  fire(type: string, event: unknown = {}) {
    this.listeners[type]!.fn(event);
  }
}

const make = (canvas = new FakeCanvas()) => new ToolpathView(canvas as unknown as HTMLCanvasElement);
const viewOf = (v: ToolpathView) => (v as unknown as { view: View }).view;
const setView = (v: ToolpathView, view: View) => {
  (v as unknown as { view: View; needFit: boolean }).view = view;
  (v as unknown as { needFit: boolean }).needFit = false;
};
const executedThrough = (v: ToolpathView) => (v as unknown as { executedThrough: number }).executedThrough;

const backplot: Backplot = {
  segments: [
    { kind: "rapid", line: 0, z0: 5, x0: 20, z1: 0, x1: 10 },
    { kind: "feed", line: 1, z0: 0, x0: 10, z1: -30, x1: 10 },
    { kind: "arc", line: 2, z0: -30, x0: 10, z1: -35, x1: 15, cz: -30, cx: 15, ccw: false },
    { kind: "thread", line: 3, z0: -35, x0: 15, z1: -60, x1: 15 },
  ],
  bounds: { zMin: -60, zMax: 5, xMin: 0, xMax: 20 },
};
const stock: StockSpec = { diameterMm: 40, lengthMm: 70, zFaceMm: 2 };
const dro = (zMm: number, xRadiusMm: number): Dro => ({
  zMm,
  xRadiusMm,
  xDiameterMm: 2 * xRadiusMm,
  xWorkMm: xRadiusMm,
  zWorkMm: zMm,
  xDtgMm: 0,
  zDtgMm: 0,
  homed: true,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ToolpathView", () => {
  it("needs a 2D context", () => {
    const canvas = new FakeCanvas();
    canvas.noContext = true;
    expect(() => make(canvas)).toThrow("no 2d context");
  });

  it("pans by the distance the pointer is dragged, and only while it is down", () => {
    const canvas = new FakeCanvas();
    const v = make(canvas);
    setView(v, { pxPerMm: 2, zCenter: 0, xCenter: 0 });
    canvas.fire("pointermove", { offsetX: 50, offsetY: 50 });
    expect(viewOf(v)).toEqual({ pxPerMm: 2, zCenter: 0, xCenter: 0 });
    canvas.fire("pointerdown", { offsetX: 100, offsetY: 100, pointerId: 3 });
    expect(canvas.captured).toEqual([3]);
    canvas.fire("pointermove", { offsetX: 120, offsetY: 90 });
    expect(viewOf(v)).toEqual({ pxPerMm: 2, zCenter: -10, xCenter: -5 });
    canvas.fire("pointerup");
    canvas.fire("pointermove", { offsetX: 0, offsetY: 0 });
    expect(viewOf(v).zCenter).toBe(-10);
    canvas.fire("pointerdown", { offsetX: 0, offsetY: 0, pointerId: 4 });
    canvas.fire("pointercancel");
    canvas.fire("pointermove", { offsetX: 40, offsetY: 0 });
    expect(viewOf(v).zCenter).toBe(-10);
  });

  it("zooms about the point under the wheel and keeps the page from scrolling", () => {
    const canvas = new FakeCanvas(400, 200);
    const v = make(canvas);
    expect(canvas.listeners.wheel!.opts).toEqual({ passive: false });
    setView(v, { pxPerMm: 4, zCenter: -40, xCenter: 0 });
    const under = screenToWorld(300, 50, viewOf(v), 400, 200);
    const preventDefault = vi.fn();
    canvas.fire("wheel", { deltaY: 300, offsetX: 300, offsetY: 50, preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    expect(viewOf(v).pxPerMm).toBeLessThan(4);
    const after = screenToWorld(300, 50, viewOf(v), 400, 200);
    expect(after.z).toBeCloseTo(under.z, 9);
    expect(after.x).toBeCloseTo(under.x, 9);
  });

  it("fits the backplot, else the stock, else a default blank; not at zero size", () => {
    const canvas = new FakeCanvas(400, 200);
    const v = make(canvas);
    canvas.fire("dblclick");
    expect(viewOf(v)).toEqual(fitView({ xMin: 0, xMax: 25, zMin: -80, zMax: 5 }, 400, 200));
    v.setBackplot(null, stock);
    v.fit();
    expect(viewOf(v)).toEqual(fitView({ xMin: 0, xMax: 20, zMin: -68, zMax: 2 }, 400, 200));
    v.setBackplot(backplot, stock);
    v.fit();
    expect(viewOf(v)).toEqual(fitView(backplot.bounds, 400, 200));
    vi.stubGlobal("window", { devicePixelRatio: 1 });
    canvas.clientWidth = 0;
    const before = viewOf(v);
    v.setBackplot(null, null);
    v.fit();
    v.render();
    expect(viewOf(v)).toBe(before);
    expect(canvas.ctx.calls).toEqual([]);
  });

  it("counts the lines before the current one as done, and all of them at the end", () => {
    const v = make();
    v.setBackplot(backplot, null);
    v.update(null, 2, true);
    expect(executedThrough(v)).toBe(1);
    v.update(null, 1, true);
    expect(executedThrough(v)).toBe(1);
    v.update(null, -1, false); // stopped early: no change
    expect(executedThrough(v)).toBe(1);
    v.update(null, 3, true);
    v.update(null, -1, false); // finished
    expect(executedThrough(v)).toBe(3);
    v.resetProgress();
    expect(executedThrough(v)).toBe(-1);
    v.update(null, -1, false);
    expect(executedThrough(v)).toBe(-1);
  });

  it("renders at the pixel ratio: stock and chuck, both profiles in their states, the tool", () => {
    vi.stubGlobal("window", { devicePixelRatio: 2 });
    const canvas = new FakeCanvas(400, 200);
    const v = make(canvas);
    v.setBackplot(backplot, stock);
    v.update(dro(-30, 10), 2, true);
    v.render();
    expect([canvas.width, canvas.height]).toEqual([800, 400]);
    const ctx = canvas.ctx;
    expect(ctx.calls.find((c) => c.name === "scale")!.args).toEqual([2, 2]);
    expect(ctx.calls.filter((c) => c.name === "clip")).toHaveLength(1);
    expect(ctx.calls.some((c) => c.name === "fillText" && c.args[0] === "CHUCK")).toBe(true);
    const stockRect = ctx.calls.find((c) => c.name === "strokeRect")!;
    expect(stockRect.strokeStyle).toBe("rgba(148, 163, 178, 0.45)");

    const segColors = new Set(["rgba(122, 143, 163, 0.55)", "#3f7fbf", "#9a6fd0", "rgba(180, 200, 150, 0.5)", "#5ad06e", "#c79af0"]);
    const segs = ctx.calls.filter((c) => c.name === "stroke" && segColors.has(c.strokeStyle as string));
    expect(segs).toHaveLength(8);
    expect(segs.slice(0, 4).every((c) => c.globalAlpha === 0.35)).toBe(true);
    const profile = segs.slice(4);
    expect(profile.map((c) => c.strokeStyle)).toEqual(["rgba(180, 200, 150, 0.5)", "#5ad06e", "#3f7fbf", "#9a6fd0"]);
    expect(profile.map((c) => c.lineWidth)).toEqual([1, 1.75, 2.5, 1.75]);
    expect(profile[3]!.dash).toEqual([8, 2, 2, 2]);

    const fills = ctx.calls.filter((c) => c.name === "fill");
    expect(fills.map((c) => c.fillStyle)).toEqual(["#ffb020"]);

    // Same size again: the canvas is not resized.
    canvas.width = 800;
    v.render();
    expect(canvas.width).toBe(800);
  });

  it("labels the grid and the scale bar in round mm, and hides an off-screen centreline", () => {
    vi.stubGlobal("window", {});
    const canvas = new FakeCanvas(400, 200);
    const v = make(canvas);
    setView(v, { pxPerMm: 4, zCenter: -40, xCenter: 0 });
    v.render();
    expect(canvas.width).toBe(400); // no devicePixelRatio: 1
    const texts = () => canvas.ctx.calls.filter((c) => c.name === "fillText").map((c) => c.args[0] as string);
    expect(texts().filter((t) => t.startsWith("Z"))).toEqual(["Z-80", "Z-60", "Z-40", "Z-20", "Z0"]);
    expect(texts()).toContain("20 mm");
    expect(texts()).toContain("℄");
    expect(texts()).not.toContain("CHUCK"); // no stock, no chuck
    canvas.ctx.calls = [];
    setView(v, { pxPerMm: 4, zCenter: -40, xCenter: 500 });
    v.render();
    expect(texts()).not.toContain("℄");
    canvas.ctx.calls = [];
    setView(v, { pxPerMm: 400, zCenter: 0.3, xCenter: 0 });
    v.render();
    expect(texts()).toContain("0.2 mm");
    canvas.ctx.calls = [];
    setView(v, { pxPerMm: 0.5, zCenter: -100, xCenter: 0 });
    v.render();
    expect(texts()).toContain("200 mm");
  });
});
