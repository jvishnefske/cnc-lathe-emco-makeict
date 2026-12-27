// @vitest-environment happy-dom
/**
 * The operator panels in a DOM (happy-dom): the DRO shows mm and inch and
 * whether the machine is referenced; the state panel shows run state,
 * turret, spindle, feed, modal codes, flags and alarms; the serial console
 * renders, switches to hex, clears and exports its transcript; the program
 * pane lists lines with their diagnostics, tracks the current line and
 * hands files and stock changes to its callbacks; the controls send the
 * command each button names and enable only what the state allows.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { DroPanel } from "../src/ui/dro";
import { StatePanel } from "../src/ui/statePanel";
import { ConsolePane } from "../src/ui/consolePane";
import { ProgramPane } from "../src/ui/programPane";
import { ControlsPanel } from "../src/ui/controls";
import type { Command, Dro, SessionState } from "../src/core/types";

const dro = (over: Partial<Dro> = {}): Dro => ({
  xRadiusMm: 5,
  xDiameterMm: 10,
  zMm: -25.4,
  xWorkMm: 2.5,
  zWorkMm: -1,
  xDtgMm: 0.25,
  zDtgMm: -0.5,
  homed: false,
  ...over,
});

const state = (over: Partial<SessionState> = {}): SessionState => ({
  run: "idle",
  dro: dro(),
  currentLine: -1,
  tool: 0,
  spindleRpm: 0,
  spindleOn: false,
  feedMmMin: 0,
  modal: [],
  alarms: [],
  singleBlock: false,
  dryRun: false,
  ...over,
});

const field = (root: HTMLElement, sel: string) => root.querySelector<HTMLElement>(sel)!;

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("DroPanel", () => {
  it("shows machine and work positions in mm and inch, and the reference state", () => {
    const p = new DroPanel();
    p.update(dro());
    const f = (k: string) => field(p.el, `[data-f="${k}"]`).textContent;
    expect(f("xdia")).toBe("10.000");
    expect(f("xdia-in")).toBe('0.3937"');
    expect(f("xrad")).toBe("5.000");
    expect(f("z")).toBe("-25.400");
    expect(f("z-in")).toBe('-1.0000"');
    expect(f("wx")).toBe("5.000"); // work X is shown as a diameter
    expect(f("wz")).toBe("-1.000");
    expect(f("dtgx")).toBe("0.250");
    expect(f("dtgz")).toBe("-0.500");
    expect(f("homed")).toBe("NOT REFERENCED");
    expect(field(p.el, '[data-f="homed"]').classList.contains("ok")).toBe(false);
    p.update(dro({ homed: true, zMm: -0 }));
    expect(f("homed")).toBe("REFERENCED");
    expect(field(p.el, '[data-f="homed"]').classList.contains("ok")).toBe(true);
    expect(f("z")).toBe("0.000"); // no "-0.000"
  });
});

describe("StatePanel", () => {
  it("shows the run state, turret, spindle, feed, modal codes and flags", () => {
    const p = new StatePanel();
    const e = (k: string) => field(p.el, `[data-e="${k}"]`);
    p.update(state());
    expect(e("badge").textContent).toBe("IDLE");
    expect(e("badge").className).toBe("state-badge st-idle");
    expect(e("tool").textContent).toBe("—");
    expect(e("spindle").textContent).toBe("off");
    expect(e("feed").textContent).toBe("—");
    expect(e("modal").textContent).toBe("—");
    expect(e("flags").textContent).toBe("—");
    p.update(state({ run: "hold", tool: 3, spindleOn: true, spindleRpm: 1199.6, feedMmMin: 254, modal: ["G21", "G90"], singleBlock: true, dryRun: true }));
    expect(e("badge").textContent).toBe("FEED HOLD");
    expect(e("badge").className).toBe("state-badge st-hold");
    expect(e("tool").textContent).toBe("T3");
    expect(e("spindle").textContent).toBe("ON · 1200 rpm");
    expect(e("feed").textContent).toBe("254 mm/min (10.0 in/min)");
    expect(e("modal").textContent).toBe("G21 G90");
    expect(e("flags").textContent).toBe("SINGLE BLOCK · DRY RUN");
  });

  it("lists the alarms and rebuilds the list only when they change", () => {
    const p = new StatePanel();
    const list = field(p.el, '[data-e="alarms"]');
    p.update(state({ run: "alarm", alarms: [{ code: "A12", message: "turret jam" }, { code: "A3", message: "limit Z" }] }));
    expect([...list.children].map((li) => li.textContent)).toEqual(["A12 — turret jam", "A3 — limit Z"]);
    const first = list.children[0];
    p.update(state({ run: "alarm", alarms: [{ code: "A12", message: "turret jam" }, { code: "A3", message: "limit Z" }] }));
    expect(list.children[0]).toBe(first);
    p.update(state());
    expect(list.children).toHaveLength(0);
  });
});

describe("ConsolePane", () => {
  it("renders only on flush, in ASCII or hex, and clears", () => {
    const p = new ConsolePane();
    const list = field(p.el, '[data-e="list"]');
    p.push({ atMs: 1500, kind: "tx", bytes: new TextEncoder().encode("G0") });
    p.note(2000, "connected");
    expect(list.textContent).toBe("");
    p.flush();
    expect(list.textContent).toBe("    1.500  TX  G0\n    2.000  --  connected");
    const hex = field(p.el, '[data-e="hex"]') as HTMLInputElement;
    hex.checked = true;
    hex.dispatchEvent(new Event("change"));
    expect(list.textContent!.split("\n")[0]).toBe("    1.500  TX  47 30");
    p.flush(); // nothing new: unchanged
    expect(list.textContent!.split("\n")[0]).toBe("    1.500  TX  47 30");
    field(p.el, '[data-e="clear"]').click();
    expect(list.textContent).toBe("");
  });

  it("keeps the last 500 entries on screen, and follows the end only when asked", () => {
    const p = new ConsolePane();
    const list = field(p.el, '[data-e="list"]');
    for (let i = 0; i < 510; i++) p.note(i, `n${i}`);
    p.flush();
    const lines = list.textContent!.split("\n");
    expect(lines).toHaveLength(500);
    expect(lines[0]).toContain("n10");
    const follow = field(p.el, '[data-e="scroll"]') as HTMLInputElement;
    follow.checked = false;
    follow.dispatchEvent(new Event("change"));
    list.scrollTop = 0;
    p.note(600, "late");
    p.flush();
    expect(list.scrollTop).toBe(0);
  });

  it("exports the whole transcript, hex and ASCII, as a timestamped text file", async () => {
    vi.useFakeTimers();
    const blobs: Blob[] = [];
    const create = vi.spyOn(URL, "createObjectURL").mockImplementation((b) => {
      blobs.push(b as Blob);
      return "blob:capture";
    });
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const clicked: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this);
    });
    const p = new ConsolePane();
    p.push({ atMs: 10, kind: "rx", bytes: new Uint8Array([0x4f, 0x4b]) });
    field(p.el, '[data-e="export"]').click();
    expect(create).toHaveBeenCalledOnce();
    expect(clicked[0]!.download).toMatch(/^emco-capture-\d{4}-\d\d-\d\dT[\d-]+Z\.txt$/);
    const text = await blobs[0]!.text();
    expect(text).toContain("#  seconds  dir  hex  |ascii|");
    expect(text).toContain("    0.010  RX   4f 4b  |OK|");
    vi.advanceTimersByTime(5000);
    expect(revoke).toHaveBeenCalledWith("blob:capture");
  });
});

describe("ProgramPane", () => {
  const make = () => {
    const onProgramText = vi.fn();
    const onStockChange = vi.fn();
    const onLoadDemo = vi.fn();
    const p = new ProgramPane({ diameterMm: 14, lengthMm: 60 }, { onProgramText, onStockChange, onLoadDemo });
    document.body.append(p.el);
    return { p, onProgramText, onStockChange, onLoadDemo };
  };

  it("lists the lines, numbered, with each line's diagnostics on it", () => {
    const { p } = make();
    p.setProgram("part.nc", ["G21", "", "G1 X5 F-1", "M30"], [
      { line: 2, column: 6, severity: "error", message: "negative feed" },
      { line: 2, column: 0, severity: "warning", message: "no spindle" },
      { line: 3, column: 0, severity: "warning", message: "no M5" },
    ]);
    expect(field(p.el, '[data-e="name"]').textContent).toBe("part.nc");
    const items = [...p.el.querySelectorAll<HTMLElement>("li.program-line")];
    expect(items.map((li) => li.querySelector(".line-num")!.textContent)).toEqual(["1", "2", "3", "4"]);
    expect(items[1]!.querySelector(".line-text")!.textContent).toBe(" ");
    expect(items[2]!.classList.contains("has-error")).toBe(true);
    expect([...items[2]!.querySelectorAll(".line-diag")].map((d) => d.textContent)).toEqual(["✕ negative feed", "▲ no spindle"]);
    expect(items[3]!.classList.contains("has-warning")).toBe(true);
    expect(p.el.querySelector(".program-empty")).toBeNull();
  });

  it("highlights and scrolls to the current line, one at a time", () => {
    const { p } = make();
    const scrolled = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrolled;
    p.setProgram("p", ["a", "b", "c"], []);
    const items = [...p.el.querySelectorAll<HTMLElement>("li.program-line")];
    p.setCurrentLine(1);
    expect(items[1]!.classList.contains("current")).toBe(true);
    expect(scrolled).toHaveBeenCalledOnce();
    p.setCurrentLine(1);
    expect(scrolled).toHaveBeenCalledOnce();
    p.setCurrentLine(2);
    expect(items[1]!.classList.contains("current")).toBe(false);
    expect(items[2]!.classList.contains("current")).toBe(true);
    p.setCurrentLine(-1);
    expect(p.el.querySelectorAll(".current")).toHaveLength(0);
  });

  it("hands a dropped or picked file's text to onProgramText", async () => {
    const { p, onProgramText } = make();
    const drop = field(p.el, '[data-e="drop"]');
    drop.dispatchEvent(new Event("dragover", { cancelable: true }));
    expect(drop.classList.contains("dragging")).toBe(true);
    drop.dispatchEvent(new Event("dragleave"));
    expect(drop.classList.contains("dragging")).toBe(false);
    const file = new File(["G0 X1\n"], "a.nc");
    const dropEvent = new Event("drop", { cancelable: true }) as Event & { dataTransfer: unknown };
    Object.defineProperty(dropEvent, "dataTransfer", { value: { files: [file] } });
    drop.dispatchEvent(dropEvent);
    expect(dropEvent.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(onProgramText).toHaveBeenCalledWith("a.nc", "G0 X1\n"));

    const input = field(p.el, '[data-e="file"]') as HTMLInputElement;
    const picked = vi.fn();
    input.click = picked;
    field(p.el, '[data-e="open"]').click();
    expect(picked).toHaveBeenCalledOnce();
    Object.defineProperty(input, "files", { value: [new File(["M30"], "b.ngc")], configurable: true });
    input.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(onProgramText).toHaveBeenCalledWith("b.ngc", "M30"));
    // A change with no file (the picker was cancelled) does nothing.
    Object.defineProperty(input, "files", { value: [], configurable: true });
    input.dispatchEvent(new Event("change"));
    expect(onProgramText).toHaveBeenCalledTimes(2);
  });

  it("reports stock changes, falling back to the defaults on an empty field, and the demo button", () => {
    const { p, onStockChange, onLoadDemo } = make();
    const dia = field(p.el, '[data-e="dia"]') as HTMLInputElement;
    const len = field(p.el, '[data-e="len"]') as HTMLInputElement;
    expect([dia.value, len.value]).toEqual(["14", "60"]);
    dia.value = "12.5";
    dia.dispatchEvent(new Event("change"));
    expect(onStockChange).toHaveBeenLastCalledWith(12.5, 60);
    dia.value = "";
    len.value = "";
    len.dispatchEvent(new Event("change"));
    expect(onStockChange).toHaveBeenLastCalledWith(14, 60);
    field(p.el, '[data-e="demo"]').click();
    expect(onLoadDemo).toHaveBeenCalledOnce();
  });
});

describe("ControlsPanel", () => {
  const make = () => {
    const sent: Command[] = [];
    const p = new ControlsPanel({ onCommand: (c) => sent.push(c) });
    return { p, sent, b: (k: string) => field(p.el, `[data-b="${k}"]`) as HTMLButtonElement & HTMLInputElement };
  };

  it("sends the command each button and toggle names", () => {
    const { sent, b } = make();
    for (const k of ["estop", "run", "hold", "resume", "home"]) b(k).click();
    const single = b("single");
    single.checked = true;
    single.dispatchEvent(new Event("change"));
    const dry = b("dry");
    dry.checked = true;
    dry.dispatchEvent(new Event("change"));
    expect(sent).toEqual([
      { kind: "abort" },
      { kind: "run" },
      { kind: "hold" },
      { kind: "resume" },
      { kind: "home" },
      { kind: "singleBlock", on: true },
      { kind: "dryRun", on: true },
    ]);
  });

  it("jogs by the selected step in the button's direction", () => {
    const { sent, b } = make();
    // 1 mm is the step selected when the panel is built.
    expect(b("step").querySelector<HTMLOptionElement>("option[selected]")!.value).toBe("1");
    (b("step") as unknown as HTMLSelectElement).value = "1";
    b("jog-x-plus").click();
    (b("step") as unknown as HTMLSelectElement).value = "0.1";
    b("jog-z-minus").click();
    b("jog-x-minus").click();
    b("jog-z-plus").click();
    expect(sent).toEqual([
      { kind: "jog", axis: "x", deltaMm: 1, feedMmMin: 300 },
      { kind: "jog", axis: "z", deltaMm: -0.1, feedMmMin: 300 },
      { kind: "jog", axis: "x", deltaMm: -0.1, feedMmMin: 300 },
      { kind: "jog", axis: "z", deltaMm: 0.1, feedMmMin: 300 },
    ]);
  });

  it("sends a non-empty MDI line on Enter and clears it", () => {
    const { sent, b } = make();
    const mdi = b("mdi");
    mdi.value = "  G1 X10 F100 ";
    mdi.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    expect(sent).toEqual([]);
    mdi.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(sent).toEqual([{ kind: "mdi", text: "G1 X10 F100" }]);
    expect(mdi.value).toBe("");
    mdi.value = "   ";
    mdi.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(sent).toHaveLength(1);
  });

  it("enables only what the state allows, never disables E-STOP, and mirrors the toggles", () => {
    const { p, b } = make();
    p.update(state({ run: "idle", dro: dro({ homed: false }) }), true, true);
    expect(["run", "hold", "resume", "home", "jog-x-plus"].map((k) => !b(k).disabled)).toEqual([true, false, false, true, true]);
    expect(b("mdi").disabled).toBe(false);
    expect(b("home").classList.contains("home-needed")).toBe(true);
    p.update(state({ run: "running", singleBlock: true, dryRun: true, dro: dro({ homed: true }) }), true, true);
    expect(["run", "hold", "resume", "home", "jog-z-minus"].map((k) => !b(k).disabled)).toEqual([false, true, false, false, false]);
    expect(b("mdi").disabled).toBe(true);
    expect(b("single").checked).toBe(true);
    expect(b("dry").checked).toBe(true);
    expect(b("home").classList.contains("home-needed")).toBe(false);
    p.update(state({ run: "disconnected" }), false, false);
    expect(b("estop").disabled).toBe(false);
    expect(b("run").disabled).toBe(true);
  });
});
