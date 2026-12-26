// Reader for Korean: our own net (MobileNetV3-Large, one peak per letter with its size, name and whether a space follows; Hangul by its three parts, the Latin letters,
// digits and marks of a Korean page by name), packaged as ocr/spotter.onnx with its alphabet in ocr/spotter.txt. It sees the whole crop at once, so no line finder runs before it.
import type { Box } from "./pixels";
import { cut, resample, triangle, type Rgba } from "./resample";

/** A crop is magnified at most this much to fill the net's square: a larger one shows the dots of a "..." as large as letters, and the net reads them as such. */
const MAGNIFY = 4;
/** Not tuned: the net's contract. A crop is fitted into a SIDE square, EDGE px from its border; no letter's box is narrower or lower than LEAST px. */
const SIDE = 384, EDGE = 4, LEAST = 4;
/** The least probability of a letter's peak. */
const PEAK = 0.35;
/**
 * Two peaks nearer than this share of the smaller one's size are one letter: `same` when both have one name, `other` when they differ (a narrow letter stands close to its
 * neighbour). Two peaks both above `strong` are two letters closer still when alike (`sameStrong`: III). A peak under `faint` beside a surer one of another name is
 * that letter's own stroke claimed twice (the right arm of a U as an I) up to `faintOther`. As the training decoder (mine_disagreements.py).
 */
const TWICE = { same: 0.65, other: 0.35, strong: 0.55, sameStrong: 0.5, faint: 0.45, faintOther: 0.75 } as const;
/** Letters whose middles differ by less than this share of the usual letter height stand on one line. */
const LINE = 0.55;
/** The net's px within which letters stand on one line however small they are (the training decoder's 2.2 cells of 4 px). */
const LINE_LEAST = 8.8;
/**
 * The net's softmax share is far too sure of itself, and ocr.ts's limits (doubt .30, faint .35, garbled .60, sideways .90) read a chance of being right: share ** SHARPEN
 * is nearer that. Fitted by likelihood on 16,440 letters of 870 real crops held out of training (v9; none of them a check or gold crop; labels partly PP-OCR's). Unproven:
 * on another version of the net, and as a scribble test (no scribble crops were measured).
 */
const SHARPEN = 2.9;
/** The slopes tried for a tilted block, in rise per run: up to the 0.3 rad past which the net reads tilted lettering badly anyway. */
const SLOPES = [0, 0.04, -0.04, 0.08, -0.08, 0.12, -0.12, 0.16, -0.16, 0.2, -0.2, 0.24, -0.24, 0.28, -0.28, 0.32, -0.32];
/** Letters smaller than this in the net's square are read again from tiles that show them larger, neighbouring tiles sharing OVERLAP of their side; at most TILES a side. */
const SMALL = 14, OVERLAP = 0.3, TILES = 3;

/** `p`: the chance that the letter's name is right (from its class's share, Hangul: of all three parts; SHARPEN). `peak`: how sure it is that a letter stands there. */
export type Spot = Box & { c: string; p: number; peak: number; space: boolean };
/** The net's maps, `rows` x `cols` cells each over the SIDE square (the two need not have the same step). */
export type Out = Record<"hm" | "geo" | "flags" | "char_cls" | "jamo", ArrayLike<number>> & { rows: number; cols: number };
/** `input` makes the net's input: called when the run's turn comes, so that queued crops hold none. */
export type Run = (input: () => Float32Array) => Promise<Out>;

/** The crop in the middle of the net's square, on the colour of its border, magnified no more than MAGNIFY times. */
export function fitted(img: Rgba): { input: () => Float32Array; kx: number; ky: number; ox: number; oy: number } {
  const k = Math.min(MAGNIFY, (SIDE - 2 * EDGE) / img.w, (SIDE - 2 * EDGE) / img.h), w = Math.min(SIDE, Math.max(8, Math.round(img.w * k))), h = Math.min(SIDE, Math.max(8, Math.round(img.h * k)));
  const ox = (SIDE - w) >> 1, oy = (SIDE - h) >> 1;
  const input = () => {
    const s = resample(img, w, h, triangle), n = SIDE * SIDE, data = new Float32Array(3 * n);
    for (let c = 0; c < 3; c++) {
      const edge: number[] = [];
      for (let x = 0; x < img.w; x++) edge.push(img.d[x * 4 + c]!, img.d[((img.h - 1) * img.w + x) * 4 + c]!);
      for (let y = 0; y < img.h; y++) edge.push(img.d[y * img.w * 4 + c]!, img.d[(y * img.w + img.w - 1) * 4 + c]!);
      data.fill(edge.sort((a, b) => a - b)[edge.length >> 1]! / 255, c * n, (c + 1) * n);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data[c * n + (y + oy) * SIDE + x + ox] = s.d[(y * w + x) * 4 + c]! / 255;
    }
    return data;
  };
  return { input, kx: w / img.w, ky: h / img.h, ox, oy }; // the sides are rounded to whole pixels, each by itself
}

/** The best of `count` classes from `from` at cell `at`, with its softmax share. */
const best = (v: ArrayLike<number>, from: number, count: number, cells: number, at: number): [number, number] => {
  let b = 0, sum = 0;
  for (let i = 1; i < count; i++) if (v[(from + i) * cells + at]! > v[(from + b) * cells + at]!) b = i;
  const top = v[(from + b) * cells + at]!;
  for (let i = 0; i < count; i++) sum += Math.exp(v[(from + i) * cells + at]! - top);
  return [b, 1 / sum];
};
const HANGUL = { first: 19, middle: 21, last: 28 } as const; // not tuned: Unicode's order of the syllables' parts

/** The letters of one run, in the net's pixels, each once. */
export function spots(o: Out, letters: string[]): Spot[] {
  const { rows, cols } = o, cells = rows * cols, found: (Spot & { x: number; y: number; w: number; h: number })[] = [], least = Math.log(PEAK / (1 - PEAK));
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
    const i = y * cols + x, v = o.hm[i]!;
    if (v <= least) continue;
    let peak = true;
    for (let dy = -1; dy <= 1 && peak; dy++) for (let dx = -1; dx <= 1; dx++) {
      const X = x + dx, Y = y + dy;
      if (X >= 0 && Y >= 0 && X < cols && Y < rows && o.hm[Y * cols + X]! > v) { peak = false; break; }
    }
    if (!peak) continue;
    let c: string, p: number;
    if (o.flags[cells + i]! > 0) {
      const { first, middle, last } = HANGUL, [a, pa] = best(o.jamo, 0, first, cells, i), [b, pb] = best(o.jamo, first, middle, cells, i), [z, pz] = best(o.jamo, first + middle, last, cells, i);
      c = String.fromCharCode(0xac00 + (a * middle + b) * last + z); p = pa * pb * pz;
    } else {
      const [a, pa] = best(o.char_cls, 0, letters.length, cells, i);
      c = letters[a]!; p = pa;
    }
    const w = Math.max(LEAST, o.geo[i]! * SIDE), h = Math.max(LEAST, o.geo[cells + i]! * SIDE), px = (x * SIDE) / cols, py = (y * SIDE) / rows;
    found.push({ x: px, y: py, w, h, x1: px - w / 2, y1: py - h / 2, x2: px + w / 2, y2: py + h / 2, c, p: p ** SHARPEN, peak: 1 / (1 + Math.exp(-v)), space: o.flags[i]! > 0 });
  }
  const kept: typeof found = [];
  for (const a of found.sort((a, b) => b.peak - a.peak)) {
    if (!kept.some((b) => { const f = a.c !== b.c ? (a.peak < TWICE.faint ? TWICE.faintOther : TWICE.other) : Math.min(a.peak, b.peak) > TWICE.strong ? TWICE.sameStrong : TWICE.same; return Math.abs(a.x - b.x) < f * Math.min(a.w, b.w) && Math.abs(a.y - b.y) < f * Math.min(a.h, b.h); })) kept.push(a);
  }
  return kept.map(({ x: _x, y: _y, w: _w, h: _h, ...s }) => s);
}

const mid = (b: Box) => [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2] as const;
const median = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1]!;

/** The letters line by line, each line from the left: along the slope on which they fall into the fewest, straightest lines. `floor`: LINE_LEAST in the letters' pixels. */
export function lines(all: Spot[], floor = LINE_LEAST): Spot[][] {
  if (!all.length) return [];
  const size = median(all.map((s) => s.y2 - s.y1)), near = Math.max(floor, LINE * size);
  let won: Spot[][] = [], least = Infinity;
  for (const slope of SLOPES) {
    const rows: { s: Spot[]; sum: number }[] = [], level = (s: Spot) => mid(s)[1] - slope * mid(s)[0];
    for (const s of [...all].sort((a, b) => level(a) - level(b))) {
      const row = rows.at(-1);
      if (row && Math.abs(level(s) - row.sum / row.s.length) <= near) { row.s.push(s); row.sum += level(s); } else rows.push({ s: [s], sum: level(s) });
    }
    let cost = rows.length;
    for (const r of rows) for (const s of r.s) cost += ((level(s) - r.sum / r.s.length) / size) ** 2;
    if (cost < least - (slope ? 0.5 : 0)) { least = cost; won = rows.map((r) => r.s.sort((a, b) => a.x1 + a.x2 - b.x1 - b.x2)); } // not tuned: a slope has to save half a line
  }
  return won;
}

/** Every letter of a crop, in its own pixels, line by line (`lines`). */
export async function spot(img: Rgba, run: Run, letters: string[]): Promise<Spot[][]> {
  const once = async (part: Rgba, dx: number, dy: number) => {
    const { input, kx, ky, ox, oy } = fitted(part);
    const back = spots(await run(input), letters).map((s): Spot => ({ ...s, x1: (s.x1 - ox) / kx + dx, y1: (s.y1 - oy) / ky + dy, x2: (s.x2 - ox) / kx + dx, y2: (s.y2 - oy) / ky + dy }));
    return { back, k: ky };
  };
  const { back, k } = await once(img, 0, 0), whole = () => lines(back, LINE_LEAST / k);
  // a crop with no letter is not read again: on bare art the tiles only invent some
  if (!back.length) return [];
  const zoom = SMALL / (median(back.map((s) => s.y2 - s.y1)) * k);
  if (zoom <= 1) return whole();
  // tiles as large as shows the letters at SMALL px and a bit: along each axis only where the crop is longer than one
  // at most TILES a side: overlapping, they cover TILES - (TILES - 1) * OVERLAP tile sides
  const side = Math.max(img.w, img.h) / Math.min(TILES - (TILES - 1) * OVERLAP, zoom * 1.3); // not tuned: 1.3, a little over the least size
  /** Where the tiles of one axis start, each with the stretch whose letters are its own: up to the middle of its overlap with the next. */
  const stops = (len: number) => {
    const count = len <= side ? 1 : Math.min(TILES, Math.ceil((len - side * OVERLAP) / (side * (1 - OVERLAP))));
    const at = Array.from({ length: count }, (_, i) => (count === 1 ? 0 : Math.round((i * (len - side)) / (count - 1))));
    return at.map((from, i) => ({ from, lo: i ? (at[i - 1]! + side + from) / 2 : -Infinity, hi: i + 1 < count ? (from + side + at[i + 1]!) / 2 : Infinity }));
  };
  const out: Spot[] = [];
  let shown = 0;
  for (const y of stops(img.h)) for (const x of stops(img.w)) {
    const tile = await once(cut(img, x.from, y.from, Math.min(img.w, x.from + Math.ceil(side)), Math.min(img.h, y.from + Math.ceil(side))), x.from, y.from), before = out.length;
    shown = Math.max(shown, tile.k);
    const taken = new Set<number>(); // a letter of an earlier tile is the twin of one letter of this one
    for (const s of tile.back) {
      // two tiles place one letter a little differently: each takes a quarter letter over its line, and the pair is merged
      const [cx, cy] = mid(s), w = s.x2 - s.x1, h = s.y2 - s.y1;
      if (cx < x.lo - w / 4 || cx >= x.hi + w / 4 || cy < y.lo - h / 4 || cy >= y.hi + h / 4) continue;
      // only letters of earlier tiles: those of one tile are already each once
      const twin = out.findIndex((t, i) => { const [tx, ty] = mid(t); return i < before && !taken.has(i) && Math.abs(tx - cx) < 0.5 * Math.min(t.x2 - t.x1, w) && Math.abs(ty - cy) < 0.5 * Math.min(t.y2 - t.y1, h); }); // not tuned: half a letter
      if (twin < 0) { out.push(s); continue; }
      taken.add(twin);
      if (s.peak > out[twin]!.peak) out[twin] = s;
    }
  }
  if (!out.length) return whole(); // the tiles showed nothing: the whole crop's letters on their own row tolerance
  // what the whole crop showed and no tile does (a letter cut by every tile's edge, or too large for one) is kept. It places a letter only to a cell of the net's
  // (4 px of its square): a tile's letter within half the larger one's size and that may be the same, and stands for one letter of the whole crop, the nearest
  const cell = 4 / k, near: [number, number, number][] = [];
  for (const [i, s] of back.entries()) for (const [j, t] of out.entries()) {
    const [cx, cy] = mid(s), [tx, ty] = mid(t), dx = Math.abs(tx - cx), dy = Math.abs(ty - cy);
    if (dx < 0.5 * Math.max(t.x2 - t.x1, s.x2 - s.x1) + cell && dy < 0.5 * Math.max(t.y2 - t.y1, s.y2 - s.y1) + cell) near.push([dx + dy, i, j]);
  }
  const seen = new Set<number>(), used = new Set<number>();
  for (const [, i, j] of near.sort((a, b) => a[0] - b[0])) if (!seen.has(i) && !used.has(j)) { seen.add(i); used.add(j); }
  out.push(...back.filter((_, i) => !seen.has(i)));
  return lines(out, LINE_LEAST / shown);
}

/** The text of the letters: a line of text a line, spaces where the net saw one. Hearts have one shape everywhere else in the extension. */
export const spelled = (rows: Spot[][]): string => rows.map((r) => r.map((s, i) => (s.c === "♡" ? "♥" : s.c) + (s.space && i + 1 < r.length ? " " : "")).join("")).join("\n");
