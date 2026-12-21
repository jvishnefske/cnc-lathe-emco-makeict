/**
 * Small G-code parser for the mock core. Not a full dialect — enough of
 * RS-274 to develop and demo the UI: G0/G1/G2/G3, G33 threading, G20/G21,
 * G90/G91, G7/G8 (diameter/radius), F/S/T, common M codes.
 *
 * All output geometry is in millimetres with X as RADIUS, per INTERFACE.md.
 * EMCO-style programs are written in diameter; diameter mode (G7) is the
 * default and X words are halved during parse.
 */

import type { Diagnostic, SegmentKind } from "../types";

export type Motion = {
  kind: SegmentKind;
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  cx?: number;
  cz?: number;
  ccw?: boolean;
  line: number;
  feedMmMin?: number;
  tool?: number;
};

export type ParsedProgram = {
  lines: string[];
  motions: Motion[];
  diagnostics: Diagnostic[];
  /** Lines that contain something worth sending to the machine. */
  blockLines: number[];
};

type Word = { letter: string; value: number; column: number };

const SUPPORTED_G = new Set([0, 1, 2, 3, 4, 7, 8, 18, 20, 21, 28, 33, 40, 90, 91, 94, 95, 96, 97]);
const SUPPORTED_M = new Set([0, 1, 2, 3, 4, 5, 6, 8, 9, 30]);

export function stripComments(line: string): string {
  let out = "";
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === "(") {
      depth++;
      out += " ";
    } else if (c === ")") {
      if (depth > 0) depth--;
      out += " ";
    } else if (depth === 0 && c === ";") {
      break;
    } else {
      out += depth === 0 ? c : " ";
    }
  }
  return out;
}

export function tokenizeLine(
  line: string,
  lineNo: number,
  diagnostics: Diagnostic[],
): Word[] {
  const text = stripComments(line);
  const words: Word[] = [];
  const re = /[A-Za-z][ \t]*([+-]?(?:\d+\.?\d*|\.\d+))?/g;
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === " " || c === "\t" || c === "\r") {
      i++;
      continue;
    }
    if (c === "%" || c === "/") {
      // program marker / block delete — skip rest of line
      return [];
    }
    if (/[A-Za-z]/.test(c)) {
      re.lastIndex = i;
      const m = re.exec(text);
      if (m && m.index === i) {
        if (m[1] === undefined) {
          diagnostics.push({
            line: lineNo,
            column: i,
            severity: "error",
            message: `word '${c.toUpperCase()}' has no number`,
          });
          i++;
          continue;
        }
        words.push({ letter: c.toUpperCase(), value: parseFloat(m[1]), column: i });
        i = re.lastIndex;
        continue;
      }
    }
    diagnostics.push({
      line: lineNo,
      column: i,
      severity: "error",
      message: `unexpected character '${c}'`,
    });
    i++;
  }
  return words;
}

export type ParserState = {
  x: number; // radius mm
  z: number;
  unitScale: number; // 1 for G21, 25.4 for G20
  absolute: boolean; // G90
  diameterMode: boolean; // G7 (default on a lathe)
  motionModal: number; // 0,1,2,3,33; -1 none yet
  feedMmMin: number;
  tool: number;
  spindleRpm: number;
  spindleOn: boolean;
  modal: string[];
};

export function initialParserState(x = 0, z = 0): ParserState {
  return {
    x,
    z,
    unitScale: 1,
    absolute: true,
    diameterMode: true,
    motionModal: -1,
    feedMmMin: 0,
    tool: 0,
    spindleRpm: 0,
    spindleOn: false,
    modal: ["G21", "G90", "G7", "G94"],
  };
}

function setModal(state: ParserState, group: string[], code: string): void {
  state.modal = state.modal.filter((m) => !group.includes(m));
  state.modal.push(code);
}

/** Per-line accumulator for words that only take effect once the line ends. */
type LineAcc = {
  sawAxisWord: boolean;
  targetX: number;
  targetZ: number;
  iOfs?: number;
  kOfs?: number;
  rArc?: number;
  lineMotion: number; // motion G given on this line, else -1 (use modal)
};

function warn(diagnostics: Diagnostic[], lineNo: number, column: number, message: string): void {
  diagnostics.push({ line: lineNo, column, severity: "warning", message });
}

function fail(diagnostics: Diagnostic[], lineNo: number, column: number, message: string): void {
  diagnostics.push({ line: lineNo, column, severity: "error", message });
}

const MOTION_GROUP = ["G0", "G1", "G2", "G3", "G33"];
const MOTION_CODES = new Set([0, 1, 2, 3, 33]);

/** Simple modal G codes: code -> [group, state mutation]. */
const MODAL_G: Record<number, { group: string[]; apply?: (s: ParserState) => void }> = {
  20: { group: ["G20", "G21"], apply: (s) => void (s.unitScale = 25.4) },
  21: { group: ["G20", "G21"], apply: (s) => void (s.unitScale = 1) },
  90: { group: ["G90", "G91"], apply: (s) => void (s.absolute = true) },
  91: { group: ["G90", "G91"], apply: (s) => void (s.absolute = false) },
  7: { group: ["G7", "G8"], apply: (s) => void (s.diameterMode = true) },
  8: { group: ["G7", "G8"], apply: (s) => void (s.diameterMode = false) },
  94: { group: ["G94", "G95"] },
  95: { group: ["G94", "G95"] },
  96: { group: ["G96", "G97"] },
  97: { group: ["G96", "G97"] },
};

function applyGWord(
  w: Word,
  lineNo: number,
  state: ParserState,
  diagnostics: Diagnostic[],
  acc: LineAcc,
): void {
  const g = Math.round(w.value * 10) / 10;
  if (!SUPPORTED_G.has(g)) {
    warn(diagnostics, lineNo, w.column, `G${g} not supported by the simulator; ignored`);
    return;
  }
  if (MOTION_CODES.has(g)) {
    acc.lineMotion = g;
    state.motionModal = g;
    setModal(state, MOTION_GROUP, `G${g}`);
    return;
  }
  const modal = MODAL_G[g];
  // G4, G18, G28, G40 accepted silently
  if (!modal) return;
  modal.apply?.(state);
  setModal(state, modal.group, `G${g}`);
  if (g === 95) {
    warn(diagnostics, lineNo, w.column, "G95 feed-per-rev: simulator treats F as mm/min");
  }
}

function applyMWord(w: Word, lineNo: number, state: ParserState, diagnostics: Diagnostic[]): void {
  const m = Math.round(w.value);
  if (!SUPPORTED_M.has(m)) {
    warn(diagnostics, lineNo, w.column, `M${m} not supported by the simulator; ignored`);
    return;
  }
  if (m === 3 || m === 4) state.spindleOn = true;
  if (m === 5 || m === 2 || m === 30) state.spindleOn = false;
}

/** Returns true if the word was an axis word (and updated the targets). */
function applyAxisWord(w: Word, state: ParserState, acc: LineAcc): boolean {
  const v = w.value;
  const raw = v * state.unitScale;
  switch (w.letter) {
    case "X": {
      const r = state.diameterMode ? raw / 2 : raw;
      acc.targetX = state.absolute ? r : state.x + r;
      return true;
    }
    case "U": // incremental X (diameter convention like X)
      acc.targetX = state.x + (state.diameterMode ? raw / 2 : raw);
      return true;
    case "Z":
      acc.targetZ = state.absolute ? raw : state.z + raw;
      return true;
    case "W":
      acc.targetZ = state.z + raw;
      return true;
    default:
      return false;
  }
}

function applyWord(
  w: Word,
  lineNo: number,
  state: ParserState,
  diagnostics: Diagnostic[],
  acc: LineAcc,
): void {
  const v = w.value;
  switch (w.letter) {
    case "N":
      break; // line numbers ignored
    case "G":
      applyGWord(w, lineNo, state, diagnostics, acc);
      break;
    case "M":
      applyMWord(w, lineNo, state, diagnostics);
      break;
    case "X":
    case "U":
    case "Z":
    case "W":
      if (applyAxisWord(w, state, acc)) acc.sawAxisWord = true;
      break;
    case "I":
      acc.iOfs = v * state.unitScale; // radius offset from start
      break;
    case "K":
      acc.kOfs = v * state.unitScale;
      break;
    case "R":
      acc.rArc = v * state.unitScale;
      break;
    case "F":
      state.feedMmMin = v * state.unitScale;
      break;
    case "S":
      state.spindleRpm = v;
      break;
    case "T": {
      // EMCO-style T0101 selects station 1; plain T1 also works.
      const t = Math.round(v);
      state.tool = t >= 100 ? Math.floor(t / 100) : t;
      break;
    }
    case "P":
    case "Q":
    case "D":
    case "L":
    case "O":
      break; // accepted, unused
    default:
      fail(diagnostics, lineNo, w.column, `unknown word '${w.letter}'`);
  }
}

/** Line-level checks on the effective motion mode. Returns false to abort. */
function checkMotionMode(
  motion: number,
  lineNo: number,
  state: ParserState,
  diagnostics: Diagnostic[],
): boolean {
  if (motion < 0) {
    fail(diagnostics, lineNo, 0, "axis word with no motion mode (no G0/G1/G2/G3 in effect)");
    return false;
  }
  if (motion === 33 && state.spindleRpm > 400) {
    warn(diagnostics, lineNo, 0, "threading on the PC Turn 50 is limited to 400 rpm");
  }
  if ((motion === 1 || motion === 2 || motion === 3) && state.feedMmMin <= 0) {
    fail(diagnostics, lineNo, 0, "feed move with no F word in effect");
  }
  return true;
}

/** Build the arc motion for G2/G3, or null (after diagnosing) if impossible. */
function buildArc(
  base: Omit<Motion, "kind">,
  ccw: boolean,
  lineNo: number,
  state: ParserState,
  acc: LineAcc,
  diagnostics: Diagnostic[],
): Motion | null {
  const { targetX, targetZ, iOfs, kOfs, rArc } = acc;
  let cx: number | undefined;
  let cz: number | undefined;
  if (iOfs !== undefined || kOfs !== undefined) {
    cx = state.x + (iOfs ?? 0);
    cz = state.z + (kOfs ?? 0);
  } else if (rArc !== undefined) {
    const c = arcCentreFromR(state.x, state.z, targetX, targetZ, rArc, ccw);
    if (c) {
      cx = c.cx;
      cz = c.cz;
    }
  }
  if (cx === undefined || cz === undefined) {
    fail(diagnostics, lineNo, 0, "arc needs I/K or a reachable R");
    return null;
  }
  const r0 = Math.hypot(state.x - cx, state.z - cz);
  const r1 = Math.hypot(targetX - cx, targetZ - cz);
  if (Math.abs(r0 - r1) > 0.01 + 0.001 * r0) {
    fail(
      diagnostics,
      lineNo,
      0,
      `arc endpoints not equidistant from centre (${r0.toFixed(3)} vs ${r1.toFixed(3)} mm)`,
    );
  }
  return { kind: "arc", ...base, cx, cz, ccw };
}

/** Parse one line's words into zero or more motions, mutating `state`. */
export function parseLine(
  words: Word[],
  lineNo: number,
  state: ParserState,
  diagnostics: Diagnostic[],
): Motion[] {
  const motions: Motion[] = [];
  const acc: LineAcc = {
    sawAxisWord: false,
    targetX: state.x,
    targetZ: state.z,
    lineMotion: -1,
  };

  for (const w of words) applyWord(w, lineNo, state, diagnostics, acc);

  if (!acc.sawAxisWord) return motions;
  const motion = acc.lineMotion >= 0 ? acc.lineMotion : state.motionModal;
  if (!checkMotionMode(motion, lineNo, state, diagnostics)) return motions;

  const base = {
    x0: state.x,
    z0: state.z,
    x1: acc.targetX,
    z1: acc.targetZ,
    line: lineNo,
    feedMmMin: motion === 0 ? undefined : state.feedMmMin,
    tool: state.tool || undefined,
  };

  if (motion === 0) {
    motions.push({ kind: "rapid", ...base });
  } else if (motion === 1) {
    motions.push({ kind: "feed", ...base });
  } else if (motion === 33) {
    motions.push({ kind: "thread", ...base });
  } else {
    const arc = buildArc(base, motion === 3, lineNo, state, acc, diagnostics);
    if (arc) motions.push(arc);
  }

  state.x = acc.targetX;
  state.z = acc.targetZ;
  return motions;
}

/** Centre of an arc defined by endpoints and radius (G2/G3 R-form). */
export function arcCentreFromR(
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  r: number,
  ccw: boolean,
): { cx: number; cz: number } | null {
  const dx = x1 - x0;
  const dz = z1 - z0;
  const d = Math.hypot(dx, dz);
  if (d < 1e-9 || d > 2 * Math.abs(r) + 1e-9) return null;
  const h = Math.sqrt(Math.max(0, r * r - (d * d) / 4));
  // Perpendicular to the chord; sign picks the minor arc for +R (per RS-274),
  // flipped for cw vs ccw and for negative R (major arc).
  let sign = ccw ? 1 : -1;
  if (r < 0) sign = -sign;
  const mx = (x0 + x1) / 2;
  const mz = (z0 + z1) / 2;
  // In the (z, x) plane treat z like the horizontal axis and x vertical.
  const ux = -dz / d;
  const uz = dx / d;
  return { cx: mx + sign * h * ux, cz: mz + sign * h * uz };
}

export function parseProgramText(text: string): ParsedProgram {
  const lines = text.split(/\r\n|\r|\n/);
  const diagnostics: Diagnostic[] = [];
  const motions: Motion[] = [];
  const blockLines: number[] = [];
  const state = initialParserState();
  for (let i = 0; i < lines.length; i++) {
    const words = tokenizeLine(lines[i]!, i, diagnostics);
    if (words.length === 0) continue;
    blockLines.push(i);
    motions.push(...parseLine(words, i, state, diagnostics));
  }
  return { lines, motions, diagnostics, blockLines };
}
