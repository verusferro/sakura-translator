// Furigana beside the characters CharSpot found (charspot.ts leaves them out of its reading): where they are, and one picture of them all to read.
// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.
import type { Img } from "./pipeline";
import type { Box } from "./pixels";
import type { Char } from "./charspot";
import { resize } from "./resample";

/** Small lettering beside a line, its box in crop pixels: the furigana `kana` of the kanji `base`, or emphasis dots (neither). */
export type Ruby = Box & { base?: string; kana?: string };
/** A column (or row, `down` false) of characters in reading order. */
export type Line = Char[];

const KANJI = /[\p{Script=Han}々]/u; // not tuned: a character class
/** Ink is a pixel whose grey is this far from the crop's paper, as in ocr.ts. */
const INK = 60;
/** In sizes of the text's own characters: how far beside the kanji furigana reaches, how far it may run past their ends, the largest side of one kana's stroke group, the least length of a column, and the share of a kanji it stands beside. */
const RUBY = { reach: 0.75, past: 0.45, kana: 0.6, least: 0.22, under: 0.25 } as const;
/** Emphasis dots stand beside kana: at least `least` marks, none larger than `size` character sizes, their middles within `row` sizes of one line. */
const DOTS = { least: 3, size: 0.3, row: 0.12 } as const;

/** The furigana columns beside the kanji of `lines` (`down`: vertical text, furigana on the right; else above) and the emphasis dots beside the rest, `size`: the characters' median size. */
export function furigana(img: Img, lines: Line[], down: boolean, size: number): Ruby[] {
  const { width: W, height: H, data } = img, all = lines.flat();
  const grey = (x: number, y: number) => { const i = (y * W + x) * 4; return (data[i]! + data[i + 1]! + data[i + 2]!) / 3; };
  const sample: number[] = [], x0 = Math.max(0, Math.floor(Math.min(...all.map((c) => c.x1)))), y0 = Math.max(0, Math.floor(Math.min(...all.map((c) => c.y1))));
  const x9 = Math.min(W, Math.ceil(Math.max(...all.map((c) => c.x2)))), y9 = Math.min(H, Math.ceil(Math.max(...all.map((c) => c.y2))));
  for (let y = y0; y < y9; y += 2) for (let x = x0; x < x9; x += 2) sample.push(grey(x, y));
  const paper = sample.sort((a, b) => a - b)[sample.length >> 1] ?? 255;
  // glyphs are lighter or darker than the paper: the paper is what most of the block is, except under very bold lettering, where a flipped sign finds no small marks beside the kanji
  const taken = new Uint8Array(W * H); // pixels of the characters themselves, and of furigana already found
  const take = (b: Box) => { for (let y = Math.max(0, Math.floor(b.y1)); y < Math.min(H, Math.ceil(b.y2)); y++) taken.fill(1, y * W + Math.max(0, Math.floor(b.x1)), y * W + Math.min(W, Math.ceil(b.x2))); };
  for (const c of all) take(c);
  const out: Ruby[] = [];
  for (const line of lines) for (let i = 0; i < line.length; i++) {
    const kanji = KANJI.test(line[i]!.c);
    let j = i;
    while (j + 1 < line.length && KANJI.test(line[j + 1]!.c) === kanji) j++;
    const run = line.slice(i, j + 1), before = line[i - 1], after = line[j + 1];
    i = j;
    const near = RUBY.reach * size, past = kanji ? RUBY.past * size : 0;
    const zone = down
      ? { x1: Math.max(...run.map((c) => c.x2)) - 1, x2: Math.max(...run.map((c) => c.x2)) + near, y1: run[0]!.y1 - (before ? past : past / 2), y2: run.at(-1)!.y2 + (after ? past : past / 2) }
      : { x1: run[0]!.x1 - past, x2: run.at(-1)!.x2 + past, y1: Math.min(...run.map((c) => c.y1)) - near, y2: Math.min(...run.map((c) => c.y1)) + 1 };
    const zx1 = Math.max(0, Math.floor(zone.x1)), zy1 = Math.max(0, Math.floor(zone.y1)), zx2 = Math.min(W, Math.ceil(zone.x2)), zy2 = Math.min(H, Math.ceil(zone.y2)), w = zx2 - zx1, h = zy2 - zy1;
    if (w <= 1 || h <= 1) continue;
    const seen = new Uint8Array(w * h), ink = (x: number, y: number) => !taken[(y + zy1) * W + x + zx1] && Math.abs(grey(x + zx1, y + zy1) - paper) > INK;
    const marks: Box[] = [];
    for (let p = 0; p < w * h; p++) {
      if (seen[p] || !ink(p % w, (p / w) | 0)) continue;
      // one stroke group: furigana's are small and stand clear of the zone's far edge (an outline, art or the next column runs on past it)
      const stack = [p], b = { x1: w, y1: h, x2: 0, y2: 0 };
      let edge = false;
      seen[p] = 1;
      while (stack.length) {
        const q = stack.pop()!, x = q % w, y = (q / w) | 0;
        b.x1 = Math.min(b.x1, x); b.x2 = Math.max(b.x2, x + 1); b.y1 = Math.min(b.y1, y); b.y2 = Math.max(b.y2, y + 1);
        if (down ? x === w - 1 : y === 0) edge = true;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy, n = ny * w + nx;
          if (nx >= 0 && ny >= 0 && nx < w && ny < h && !seen[n] && ink(nx, ny)) { seen[n] = 1; stack.push(n); }
        }
      }
      if (edge || b.x2 - b.x1 > RUBY.kana * size || b.y2 - b.y1 > RUBY.kana * size) continue;
      marks.push({ x1: b.x1 + zx1, y1: b.y1 + zy1, x2: b.x2 + zx1, y2: b.y2 + zy1 });
    }
    const middle = (b: Box) => (down ? b.x1 + b.x2 : b.y1 + b.y2) / 2, middles = marks.map(middle);
    if (!kanji && (marks.length < DOTS.least || marks.some((b) => Math.max(b.x2 - b.x1, b.y2 - b.y1) > DOTS.size * size) || Math.max(...middles) - Math.min(...middles) > DOTS.row * size)) continue;
    if (!marks.length) continue;
    const box = { x1: Math.min(...marks.map((b) => b.x1)), y1: Math.min(...marks.map((b) => b.y1)), x2: Math.max(...marks.map((b) => b.x2)), y2: Math.max(...marks.map((b) => b.y2)) };
    if ((down ? box.y2 - box.y1 : box.x2 - box.x1) < RUBY.least * size) continue;
    take(box);
    // furigana over the first half of a compound (とうきょう beside 東京大学) is that half's
    const [from, to] = down ? [box.y1, box.y2] : [box.x1, box.x2], under = run.filter((c) => { const [a, b] = down ? [c.y1, c.y2] : [c.x1, c.x2]; return Math.min(b, to) - Math.max(a, from) >= RUBY.under * (b - a); });
    out.push(kanji ? { ...box, base: (under.length ? under : run).map((c) => c.c).join("") } : box);
  }
  return out;
}

const CELL = 32, GAP = 24, PAD = 2; // not tuned: the picture's own layout (a kana of about CELL px, columns GAP px apart, PAD px of paper kept round each)
/** One picture of the furigana columns `rubies` cut from `img`, side by side (rows: one under the other), and the strip of it each stands in, across the reading direction. */
export function rubySheet(img: Img, rubies: Ruby[], down: boolean): { img: Img; strips: [from: number, to: number][]; gap: number } {
  const cuts = rubies.map((b) => {
    const x1 = Math.max(0, b.x1 - PAD), y1 = Math.max(0, b.y1 - PAD), x2 = Math.min(img.width, b.x2 + PAD), y2 = Math.min(img.height, b.y2 + PAD), w = x2 - x1, h = y2 - y1, d = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) d.set(img.data.subarray(((y1 + y) * img.width + x1) * 4, ((y1 + y) * img.width + x2) * 4), y * w * 4);
    const k = CELL / Math.max(1, down ? b.x2 - b.x1 : b.y2 - b.y1);
    return resize({ d, w, h }, Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)));
  });
  const across = cuts.reduce((n, c) => n + (down ? c.w : c.h) + GAP, GAP), along = Math.max(...cuts.map((c) => (down ? c.h : c.w))) + 2 * GAP;
  const width = down ? across : along, height = down ? along : across, data = new Uint8ClampedArray(width * height * 4), strips: [number, number][] = [];
  const corner = cuts[0]!.d; // paper: the first cut's own corner, which its padding keeps clear of ink
  for (let p = 0; p < width * height; p++) for (let c = 0; c < 4; c++) data[p * 4 + c] = c === 3 ? 255 : corner[c]!;
  let at = GAP;
  for (const c of cuts) {
    const ox = down ? at : GAP, oy = down ? GAP : at;
    for (let y = 0; y < c.h; y++) data.set(c.d.subarray(y * c.w * 4, (y + 1) * c.w * 4), ((oy + y) * width + ox) * 4);
    strips.push([at, at + (down ? c.w : c.h)]);
    at += (down ? c.w : c.h) + GAP;
  }
  return { img: { data, width, height }, strips, gap: GAP };
}
