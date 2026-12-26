import { expect, spyOn, test } from "bun:test";
import { lines, spelled, spot, spots, type Out, type Run, type Spot } from "../src/spotter";

const ABC = ["a", "l", "i"];
/** Synthetic net outputs: letters at cells of a `rows` x `cols` grid; `w`, `h` in the net's px. */
type L = { x: number; y: number; c?: number; hangul?: [number, number, number]; w?: number; h?: number; hm?: number; logit?: number; space?: boolean };
function out(rows: number, cols: number, letters: L[]): Out {
  const n = rows * cols, hm = new Float32Array(n).fill(-10), geo = new Float32Array(4 * n), flags = new Float32Array(3 * n).fill(-5);
  const char_cls = new Float32Array(ABC.length * n), jamo = new Float32Array(68 * n);
  for (const l of letters) {
    const i = l.y * cols + l.x;
    hm[i] = l.hm ?? 4; geo[i] = (l.w ?? 12) / 384; geo[n + i] = (l.h ?? 20) / 384;
    if (l.space) flags[i] = 5;
    if (l.hangul) { flags[n + i] = 5; for (const [k, at] of [0, 19, 40].entries()) jamo[(at + l.hangul[k]!) * n + i] = l.logit ?? 20; }
    else char_cls[(l.c ?? 0) * n + i] = l.logit ?? 20;
  }
  return { rows, cols, hm, geo, flags, char_cls, jamo };
}
const at = (s: Spot) => [s.c, (s.x1 + s.x2) / 2, (s.y1 + s.y2) / 2];

test("a letter's confidence is its class's share, not the height of its peak", () => {
  const [sure, unsure] = spots(out(96, 96, [{ x: 10, y: 10, logit: 20 }, { x: 40, y: 10, logit: 0.1, hm: 9 }]), ABC).sort((a, b) => a.x1 - b.x1);
  expect(sure!.p).toBeGreaterThan(0.99);
  expect(unsure!.p).toBeCloseTo((Math.exp(0.1) / (Math.exp(0.1) + 2)) ** 2.9, 5); // under every limit of ocr.ts, though its peak is near 1
});

test("a Hangul letter is as sure as its three parts together", () => {
  const [s] = spots(out(96, 96, [{ x: 10, y: 10, hangul: [0, 0, 0], logit: 3 }]), ABC);
  const share = (n: number) => Math.exp(3) / (Math.exp(3) + n - 1);
  expect(s!.c).toBe("가");
  expect(s!.p).toBeCloseTo((share(19) * share(21) * share(28)) ** 2.9, 5);
});

test("the grid's size is the net's: the same letters at 96x96 and at 96 high by 192 wide", () => {
  const want = [["a", 40, 80], ["l", 200, 80]];
  expect(spots(out(96, 96, [{ x: 10, y: 20 }, { x: 50, y: 20, c: 1 }]), ABC).map(at).sort((a, b) => +a[1]! - +b[1]!)).toEqual(want);
  expect(spots(out(96, 192, [{ x: 20, y: 20 }, { x: 100, y: 20, c: 1 }]), ABC).map(at).sort((a, b) => +a[1]! - +b[1]!)).toEqual(want);
});

test("two thin letters 3 columns apart on the wide grid are two letters", () => {
  for (const c of [1, 2]) expect(spots(out(96, 192, [{ x: 20, y: 20, c: 1, w: 7 }, { x: 23, y: 20, c, w: 7 }]), ABC)).toHaveLength(2);
});

test("alike peaks 0.57 of their width apart: two letters when both are sure, one when either is weak", () => {
  const pair = (second: number) => spots(out(96, 192, [{ x: 20, y: 20, w: 14, hm: 3 }, { x: 24, y: 20, w: 14, hm: second }]), ABC);
  expect(pair(2)).toHaveLength(2);
  expect(pair(0)).toHaveLength(1); // a probability of 0.5: under `strong`
});

test("a faint peak of another name on a sure letter's stroke is not a letter; a sure one there is", () => {
  const beside = (second: number) => spots(out(96, 192, [{ x: 20, y: 20, c: 1, w: 16, hm: 2 }, { x: 24, y: 20, c: 2, w: 16, hm: second }]), ABC); // half a width away
  expect(beside(-0.4)).toHaveLength(1); // 0.40
  expect(beside(0)).toHaveLength(2); // 0.50
});

test("small letters within 8.8 px of one height stand on one line", () => {
  const s = (x: number, y: number): Spot => ({ x1: x, y1: y, x2: x + 5, y2: y + 6, c: "a", p: 1, peak: 1, space: false });
  expect(lines([s(0, 0), s(10, 7), s(20, 0), s(30, 7)])).toHaveLength(1);
  expect(lines([s(0, 0), s(0, 12)])).toHaveLength(2);
});

/** A grey page with pure-colour marks, and a net that reads each mark it is shown as a letter: what every tile sees follows from the tile. */
function page(w: number, h: number, marks: [number, number][], size: number) {
  const d = new Uint8ClampedArray(w * h * 4).fill(128);
  for (const [x, y] of marks) for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) d.set([0, 0, 0, 255], ((y + j) * w + x + i) * 4);
  return { d, w, h };
}
/** The dark squares of the net's input, as letters on a 96x96 grid. */
function found(data: Float32Array): L[] {
  const seen = new Uint8Array(384 * 384), letters: L[] = [];
  for (let p = 0; p < seen.length; p++) {
    if (seen[p] || data[p]! > 0.25) continue;
    let x1 = 384, x2 = 0, y1 = 384, y2 = 0;
    for (const queue = [p]; queue.length; ) {
      const q = queue.pop()!;
      if (q < 0 || q >= seen.length || seen[q] || data[q]! > 0.25) continue;
      seen[q] = 1;
      const x = q % 384, y = (q - x) / 384;
      x1 = Math.min(x1, x); x2 = Math.max(x2, x + 1); y1 = Math.min(y1, y); y2 = Math.max(y2, y + 1);
      queue.push(q - 1, q + 1, q - 384, q + 384);
    }
    letters.push({ x: Math.round((x1 + x2) / 8), y: Math.round((y1 + y2) / 8), w: x2 - x1, h: y2 - y1 });
  }
  return letters;
}
const net = (seen: (letters: L[], call: number) => L[] = (l) => l): Run & { calls: number } => {
  const run = Object.assign(async (input: () => Float32Array) => out(96, 96, seen(found(input()), run.calls++)), { calls: 0 });
  return run;
};
const count = (rows: Spot[][]) => rows.flat().length;

test("a crop read as one letter is read again from tiles, one read as empty is not", async () => {
  const marks: [number, number][] = [[100, 100], [900, 100], [500, 900]], img = page(1200, 1200, marks, 20);
  expect(count(await spot(img, net((l, call) => (call ? l : l.slice(0, 1))), ABC))).toBe(3);
  const empty = net((l, call) => (call ? l : []));
  expect(await spot(img, empty, ABC)).toEqual([]);
  expect(empty.calls).toBe(1);
});

test("a letter in two tiles' overlap is read once", async () => {
  // marks all along a long crop, so that some stand on every line between two tiles
  const marks = Array.from({ length: 58 }, (_, i): [number, number] => [20 + i * 20, 40]), run = net();
  const rows = await spot(page(1200, 100, marks, 10), run, ABC);
  expect(run.calls).toBeGreaterThan(2);
  expect(count(rows)).toBe(marks.length);
});

// a fallback returned as a reading would be kept for the crop for good (ocr.ts `memo`)
test("a failing tile fails the read", async () => {
  const run = net((l, call) => { if (call) throw new Error("tile"); return l; });
  await expect(spot(page(1200, 1200, [[100, 100], [900, 100]], 20), run, ABC)).rejects.toThrow("tile");
});

test("a letter the whole crop showed and no tile does is kept", async () => {
  const rows = await spot(page(1200, 1200, [[100, 100], [1000, 1000]], 20), net((l, call) => (call > 1 ? [] : l)), ABC);
  expect(rows).toHaveLength(2);
});

test("a letter of an earlier tile is the twin of one letter of the next, not of two", async () => {
  // a 960 crop is read from 3x3 tiles 422 px wide, from 0 and 269: the letters below stand in the overlap of the first two
  const answers: L[][] = [[{ x: 35, y: 11, w: 8, h: 8 }], [{ x: 78, y: 23, w: 18, h: 18 }], [{ x: 17, y: 23, w: 18, h: 18 }, { x: 19, y: 23, c: 1, w: 18, h: 18 }]];
  let call = 0;
  const rows = await spot(page(960, 960, [], 0), async () => out(96, 96, answers[call++] ?? []), ABC);
  expect(count(rows)).toBe(2);
});

test("at most three tiles an axis", async () => {
  const run = net((l, call) => (call ? [] : [{ x: 48, y: 48, w: 4, h: 4 }]));
  await spot(page(1200, 1200, [], 0), run, ABC);
  expect(run.calls).toBe(10);
});

test("a flat crop's letters come back inside it: each side is scaled by itself", async () => {
  // 960x8 is shown 376x8, not 376x3: the middle of what is shown is the middle of the crop
  const [[s]] = await spot(page(960, 8, [], 0), async () => out(96, 96, [{ x: 48, y: 48, w: 40, h: 40 }]), ABC) as [[Spot]];
  expect((s.y1 + s.y2) / 2).toBeCloseTo(4, 5);
});

test("tiles that show no letter leave the whole crop's lines as they were", async () => {
  // two letters 8 px of the net's square apart in height: one line by the whole crop's row tolerance, two by a tile's
  let call = 0;
  const rows = await spot(page(960, 960, [], 0), async () => out(96, 96, call++ ? [] : [{ x: 20, y: 20, w: 8, h: 8 }, { x: 40, y: 22, c: 1, w: 8, h: 8 }]), ABC);
  expect(rows).toHaveLength(1);
});

test("one tile letter stands for one letter of the whole crop, not for its neighbour too", async () => {
  // the whole crop shows two letters 31 px apart, a tile one of them, boxed wider than it is
  let call = 0;
  const answers: L[][] = [[{ x: 35, y: 11, w: 12, h: 8 }, { x: 38, y: 11, c: 1, w: 12, h: 8 }], [{ x: 78, y: 23, w: 40, h: 18 }]];
  expect(count(await spot(page(960, 960, [], 0), async () => out(96, 96, answers[call++] ?? []), ABC))).toBe(2);
});
