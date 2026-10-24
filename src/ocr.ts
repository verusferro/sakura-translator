// On-device OCR: PP-OCRv5 mobile (Apache-2.0) line detector + Korean, Latin (Spanish) or CJK (Chinese and Japanese: one
// recognizer for simplified, traditional and kana) recognizer, single-thread WASM inside detector-worker.ts. Replaced the vision-model reader: same accuracy on
// 60 bubbles (Korean 11.7% vs 12.4% character error, Spanish 11.8% vs 11.2%) in 0.15–0.25 s per bubble instead of a
// 1.1–3 s network round trip.
import * as ort from "onnxruntime-web/wasm";

export type Lang = "korean" | "latin" | "japanese" | "chinese";
type Stat = { sum: number; n: number; min?: number }; // confidence mass and weakest emitted glyph
type Rgba = { d: Uint8Array | Uint8ClampedArray; w: number; h: number };
type Row = [number, number, number, number][];
const cjk = (lang: Lang) => lang === "japanese" || lang === "chinese";

/** Ruby is smaller lettering immediately right of a vertical base, not another dialogue column. */
export function rubyBeside(r: { x1: number; x2: number; y1: number; y2: number }, b: { x1: number; x2: number; y1: number; y2: number }): boolean {
  const rw = r.x2 - r.x1, bw = b.x2 - b.x1;
  return rw >= 5 && rw <= 0.55 * bw && r.x1 >= b.x2 && r.x1 - b.x2 <= 0.7 * bw
    && r.y1 >= b.y1 - 0.25 * bw && r.y2 <= b.y2 + 0.25 * bw;
}

function resize(s: Rgba, w: number, h: number): Rgba {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(s.h - 1, Math.max(0, ((y + 0.5) * s.h) / h - 0.5)), y0 = Math.floor(sy), y1 = Math.min(s.h - 1, y0 + 1), fy = sy - y0;
    for (let x = 0; x < w; x++) {
      const sx = Math.min(s.w - 1, Math.max(0, ((x + 0.5) * s.w) / w - 0.5)), x0 = Math.floor(sx), x1 = Math.min(s.w - 1, x0 + 1), fx = sx - x0;
      for (let c = 0; c < 3; c++) {
        const p = (yy: number, xx: number) => s.d[(yy * s.w + xx) * 4 + c]!;
        d[(y * w + x) * 4 + c] = (p(y0, x0) * (1 - fx) + p(y0, x1) * fx) * (1 - fy) + (p(y1, x0) * (1 - fx) + p(y1, x1) * fx) * fy;
      }
    }
  }
  return { d, w, h };
}
// Separable resampling: `taps(n, m)` gives, for each of m outputs along an axis of n inputs, the first input and the weights
type Tap = { i: number; t: number[] };
function sample(s: Rgba, w: number, h: number, taps: (n: number, m: number) => Tap[]): Rgba {
  const tx = taps(s.w, w), ty = taps(s.h, h), mid = new Float32Array(w * s.h * 3), d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < s.h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) {
    const { i, t } = tx[x]!;
    let v = 0;
    for (let j = 0; j < t.length; j++) v += t[j]! * s.d[(y * s.w + i + j) * 4 + c]!;
    mid[(y * w + x) * 3 + c] = v;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const { i, t } = ty[y]!;
    for (let c = 0; c < 3; c++) {
      let v = 0;
      for (let j = 0; j < t.length; j++) v += t[j]! * mid[((i + j) * w + x) * 3 + c]!;
      d[(y * w + x) * 4 + c] = v;
    }
    d[(y * w + x) * 4 + 3] = 255;
  }
  return { d, w, h };
}
// weights f((input − centre) / scale) within ±radius·scale of each output's centre; the kernel widens by the shrink factor
const kernel = (radius: number, f: (x: number) => number) => (n: number, m: number): Tap[] => Array.from({ length: m }, (_, o) => {
  const scale = Math.max(1, n / m), c = ((o + 0.5) * n) / m - 0.5, i = Math.max(0, Math.floor(c - radius * scale)), end = Math.min(n - 1, Math.ceil(c + radius * scale));
  const t = Array.from({ length: end - i + 1 }, (_, j) => f((i + j - c) / scale)), sum = t.reduce((a, b) => a + b, 0);
  return { i, t: t.map((v) => v / sum) };
});
const lanczos = kernel(3, (x) => (x === 0 ? 1 : Math.abs(x) >= 3 ? 0 : (3 * Math.sin(Math.PI * x) * Math.sin((Math.PI * x) / 3)) / (Math.PI * x) ** 2));
const gauss = kernel(4.5, (x) => Math.exp(-(x * x) / 4.5)); // σ = 1.5 px
/** A line for the CJK recognizer. Small lettering (a vertical column's cells are ~25 px against the model's 48) is
 * enlarged; bilinear blurs away the hairline strokes of mincho type that tell 岩 from 台. Lanczos plus a light unsharp
 * mask (only when enlarging; amounts 0.3–1 read 岩, from 0.7 つ starts reading っ and from 1 己 reads 已) keeps them. */
export function cjkLine(s: Rgba, w: number, h: number): Rgba {
  const r = sample(s, w, h, lanczos);
  if (h <= s.h) return r;
  const b = sample(r, w, h, gauss);
  for (let p = 0; p < r.d.length; p++) if (p % 4 < 3) r.d[p] = r.d[p]! + 0.5 * (r.d[p]! - b.d[p]!);
  return r;
}
const cut = (s: Rgba, x1: number, y1: number, x2: number, y2: number): Rgba => {
  const w = x2 - x1, h = y2 - y1, d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) d.set(s.d.subarray(((y1 + y) * s.w + x1) * 4, ((y1 + y) * s.w + x2) * 4), y * w * 4);
  return { d, w, h };
};
// rotate so that direction `a` (radians, y down) becomes horizontal; canvas grows to fit, edges clamp
function level(s: Rgba, a: number): Rgba {
  const c = Math.cos(a), n = Math.sin(a), w = Math.ceil(s.w * Math.abs(c) + s.h * Math.abs(n)), h = Math.ceil(s.w * Math.abs(n) + s.h * Math.abs(c));
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const u = x - w / 2, v = y - h / 2;
      const sx = Math.min(s.w - 1, Math.max(0, Math.round(s.w / 2 + u * c - v * n))), sy = Math.min(s.h - 1, Math.max(0, Math.round(s.h / 2 + u * n + v * c)));
      const i = (sy * s.w + sx) * 4, o = (y * w + x) * 4;
      d[o] = s.d[i]!; d[o + 1] = s.d[i + 1]!; d[o + 2] = s.d[i + 2]!; d[o + 3] = 255;
    }
  return { d, w, h };
}
// CHW float in BGR order (PaddleOCR trains on cv2 images)
function tensor(s: Rgba, mean: number[], std: number[]): ort.Tensor {
  const f = new Float32Array(3 * s.w * s.h), n = s.w * s.h;
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) f[c * n + i] = (s.d[i * 4 + (2 - c)]! / 255 - mean[c]!) / std[c]!;
  return new ort.Tensor("float32", f, [1, 3, s.h, s.w]);
}

/** `base`: URL of the ocr/ dir holding det.onnx, rec-<model>.onnx and dict-<model>.txt (model: korean, latin, cjk). */
export function createOcr(base: string) {
  const session = (f: string) => fetch(base + f).then((r) => r.arrayBuffer()).then((b) => ort.InferenceSession.create(new Uint8Array(b), { executionProviders: ["wasm"] }));
  let det: Promise<ort.InferenceSession> | undefined;
  const rec: Record<string, Promise<[ort.InferenceSession, string[]]>> = {};
  const recOf = (lang: Lang) => {
    const model = cjk(lang) ? "cjk" : lang;
    return (rec[model] ??= Promise.all([session(`rec-${model}.onnx`), fetch(`${base}dict-${model}.txt`).then((r) => r.text()).then((t) => t.replace(/\n$/, "").split("\n"))]));
  };

  // text lines of a crop, grouped into rows (words of one line come back as separate boxes) read left to right, plus
  // the median slant of the elongated lines (radians, y down)
  async function lines(img: Rgba): Promise<[Row[], number, Row]> {
    const d = await (det ??= session("det.onnx"));
    // short side → 320 (small bubbles), long side ≤ 960, both multiples of 32
    const k = Math.min(960 / Math.max(img.w, img.h), Math.max(1, 320 / Math.min(img.w, img.h)));
    const W = Math.max(32, Math.round((img.w * k) / 32) * 32), H = Math.max(32, Math.round((img.h * k) / 32) * 32);
    const out = await d.run({ [d.inputNames[0]!]: tensor(resize(img, W, H), [0.485, 0.456, 0.406], [0.229, 0.224, 0.225]) });
    const prob = out[d.outputNames[0]!]!.data as Float32Array;
    const seen = new Uint8Array(W * H), boxes: Row = [], slants: number[] = [];
    for (let s = 0; s < W * H; s++) {
      if (seen[s] || prob[s]! < 0.3) continue;
      let x1 = W, y1 = H, x2 = 0, y2 = 0, sum = 0, n = 0, mx = 0, my = 0, mxx = 0, myy = 0, mxy = 0;
      const stack = [s];
      seen[s] = 1;
      while (stack.length) {
        const p = stack.pop()!, x = p % W, y = (p - x) / W;
        x1 = Math.min(x1, x); x2 = Math.max(x2, x); y1 = Math.min(y1, y); y2 = Math.max(y2, y); sum += prob[p]!; n++;
        mx += x; my += y; mxx += x * x; myy += y * y; mxy += x * y;
        for (const q of [p - 1, p + 1, p - W, p + W])
          if (q >= 0 && q < W * H && !seen[q] && prob[q]! >= 0.3 && Math.abs((q % W) - x) <= 1) { seen[q] = 1; stack.push(q); }
      }
      if (sum / n < 0.6 || x2 - x1 < 3 || y2 - y1 < 3) continue;
      // principal axis of the component; only clearly line-shaped ones (long axis ≥ 3× the short one) vote
      const cxx = mxx / n - (mx / n) ** 2, cyy = myy / n - (my / n) ** 2, cxy = mxy / n - (mx / n) * (my / n);
      const r = Math.hypot(cxx - cyy, 2 * cxy), l1 = (cxx + cyy + r) / 2, l2 = (cxx + cyy - r) / 2;
      const a = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
      if (l1 >= 9 * Math.max(l2, 0.01) && Math.abs(a) < 0.5) slants.push(a);
      // unclip ≈ area·1.5/perimeter, as in DB post-processing
      const bw = x2 - x1 + 1, bh = y2 - y1 + 1, u = (bw * bh * 1.5) / (2 * (bw + bh));
      boxes.push([Math.max(0, (x1 - u) / k), Math.max(0, (y1 - u) / k), Math.min(img.w, (x2 + 1 + u) / k), Math.min(img.h, (y2 + 1 + u) / k)]);
    }
    const rows: Row[] = [];
    for (const b of boxes.sort((a, c) => a[1] - c[1])) {
      const row = rows.find((r) => {
        const t = Math.max(...r.map((x) => x[1])), u = Math.min(...r.map((x) => x[3]));
        return Math.min(u, b[3]) - Math.max(t, b[1]) > 0.5 * Math.min(u - t, b[3] - b[1]);
      });
      if (row) row.push(b); else rows.push([b]);
    }
    slants.sort((a, c) => a - c);
    return [rows.sort((a, c) => a[0]![1] - c[0]![1]).map((r) => r.sort((a, c) => a[0] - c[0])), slants[slants.length >> 1] ?? 0, boxes];
  }

  /** Characters of one strip with their position across it (0–1), from the CTC timestep that emitted them. */
  async function recognize(img: Rgba, lang: Lang, stat?: Stat): Promise<[string, number][]> {
    const [s, chars] = await recOf(lang);
    const W = Math.min(3200, Math.max(16, Math.round((48 * img.w) / img.h)));
    const out = await s.run({ [s.inputNames[0]!]: tensor((cjk(lang) ? cjkLine : resize)(img, W, 48), [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]) });
    const o = out[s.outputNames[0]!]!, [, T, C] = o.dims as number[], p = o.data as Float32Array;
    // CTC greedy decode: index 0 is blank, the last extra index is a space
    const text: [string, number][] = [];
    let last = 0;
    for (let t = 0; t < T!; t++) {
      let best = 0;
      for (let c = 1; c < C!; c++) if (p[t * C! + c]! > p[t * C! + best]!) best = c;
      if (best && best !== last) {
        text.push([best - 1 < chars.length ? chars[best - 1]! : " ", (t + 0.5) / T!]);
        if (stat) { const v = p[t * C! + best]!; stat.sum += v; stat.n++; stat.min = Math.min(stat.min ?? 1, v); }
      }
      last = best;
    }
    return text;
  }

  /** Chinese and Japanese set vertically (self-published books, most manga): columns run top to bottom, right to left. Returns
   * undefined when the crop isn't vertical. Detector boxes that stack up (a column split in two, or one box per glyph
   * or per row of a few columns) form a block; a block much taller than wide is vertical text, and the ink splits it
   * into columns. Small kana immediately right of a main column are read separately and attached as ruby, never speech.
   * Each main column becomes a strip of upright glyph cells separated by blank gaps (CTC merges repeated glyphs that touch). */
  async function vertical(img: Rgba, boxes: Row, lang: Lang, stat?: Stat): Promise<string | undefined> {
    type B = Row[number];
    const w = (b: B) => b[2] - b[0], h = (b: B) => b[3] - b[1];
    const blocks = boxes.map((b) => ({ u: [...b] as B, m: [b] }));
    for (let merged = true; merged; ) {
      merged = false;
      for (let i = 0; i < blocks.length && !merged; i++) for (let j = i + 1; j < blocks.length && !merged; j++) {
        const a = blocks[i]!, c = blocks[j]!;
        const ox = Math.min(a.u[2], c.u[2]) - Math.max(a.u[0], c.u[0]), gy = Math.max(a.u[1], c.u[1]) - Math.min(a.u[3], c.u[3]);
        if (ox > 0.5 * Math.min(w(a.u), w(c.u)) && gy < 0.8 * Math.min(h(a.u), h(c.u), w(a.u), w(c.u))) {
          [a.u[0], a.u[1], a.u[2], a.u[3]] = [Math.min(a.u[0], c.u[0]), Math.min(a.u[1], c.u[1]), Math.max(a.u[2], c.u[2]), Math.max(a.u[3], c.u[3])];
          a.m.push(...c.m); blocks.splice(j, 1); merged = true;
        }
      }
    }
    const area = (b: B) => w(b) * h(b);
    // a few short horizontal lines also stack up: their boxes are flat (≥ 3:1), a vertical block's rows are not
    const flat = (k: (typeof blocks)[number]) => k.m.filter((b) => w(b) >= 3 * h(b)).length > k.m.length / 2;
    const tall = blocks.filter((k) => h(k.u) >= 1.6 * w(k.u) && !flat(k));
    if (!tall.length || tall.reduce((s, k) => s + area(k.u), 0) <= blocks.reduce((s, k) => s + area(k.u), 0) / 2) return undefined;
    const grey = (x: number, y: number) => { const i = (y * img.w + x) * 4; return (img.d[i]! + img.d[i + 1]! + img.d[i + 2]!) / 3; };
    // ink touching the edge of a block is the bubble outline or art, not lettering (the blocks carry a margin of blank
    // paper): flood it from the border so it neither shifts the glyph grid nor ends up inside a glyph cell
    const dead = new Uint8Array(img.w * img.h);
    // `sign`: which side of the surface the lettering is on (-1 darker, 1 lighter, 0 either). Black lettering with a thick
    // white halo on grey (narration boxes, free text over art) has both sides far from the surface; the halo merged the
    // glyphs of a column (no blank rows to fit the pitch on) and read as garbage, so the stronger side alone is the ink.
    const isInk = (x: number, y: number, bg: number, sign: number) => { const v = (grey(x, y) - bg) * (sign || 1); return sign ? v > 60 : Math.abs(v) > 60; };
    // columns of every block. The detector's boxes are inflated by the DB unclip (≈ ½ glyph on each side), so glyph
    // size comes from the ink itself: the x-projection of the block splits into runs at blank columns; the glyph size
    // is the median width of the wide runs; Japanese slivers are retained for spatial ruby association below.
    const cols: { x1: number; x2: number; y1: number; y2: number; bg: number; sign: number; g: number }[] = [];
    const slivers: typeof cols = [];
    // once the region is vertical, its short columns (a two-glyph column's box is nearly square) count too
    for (const k of blocks.filter((k) => h(k.u) >= w(k.u) && !flat(k))) {
      const [x1, y1, x2, y2] = [Math.max(0, Math.floor(k.u[0])), Math.max(0, Math.floor(k.u[1])), Math.min(img.w, Math.ceil(k.u[2])), Math.min(img.h, Math.ceil(k.u[3]))];
      const edge: number[] = [];
      for (let x = x1; x < x2; x++) edge.push(grey(x, y1), grey(x, y2 - 1));
      for (let y = y1; y < y2; y++) edge.push(grey(x1, y), grey(x2 - 1, y));
      const bg = edge.sort((p, q) => p - q)[edge.length >> 1] ?? 255;
      let dark = 0, light = 0;
      for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) { const v = grey(x, y) - bg; dark = Math.max(dark, -v); light = Math.max(light, v); }
      const sign = dark > 60 && light > 60 ? (dark >= light ? -1 : 1) : 0;
      const seeds: number[] = [];
      for (let x = x1; x < x2; x++) seeds.push(y1 * img.w + x, (y2 - 1) * img.w + x);
      for (let y = y1; y < y2; y++) seeds.push(y * img.w + x1, y * img.w + x2 - 1);
      while (seeds.length) {
        const p = seeds.pop()!, x = p % img.w, y = (p - x) / img.w;
        if (x < x1 || x >= x2 || y < y1 || y >= y2 || dead[p] || !isInk(x, y, bg, sign)) continue;
        dead[p] = 1;
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) seeds.push((y + dy) * img.w + x + dx); // 5×5: JPEG leaves 1 px gaps in thin outline strokes
      }
      const runs: [number, number][] = [];
      let start = -1, end = 0, zero = 0;
      for (let x = x1; x <= x2; x++) {
        let ink = 0;
        if (x < x2) for (let y = y1; y < y2; y++) if (!dead[y * img.w + x] && isInk(x, y, bg, sign)) ink++;
        if (ink >= 2) { if (start < 0) start = x; end = x + 1; zero = 0; }
        else if (start >= 0 && (x === x2 || ++zero >= 2)) { runs.push([start, end]); start = -1; }
      }
      const widest = Math.max(0, ...runs.map(([a, b]) => b - a)), wide = runs.map(([a, b]) => b - a).filter((r) => r >= 0.5 * widest).sort((p, q) => p - q);
      const g = Math.max(8, wide[wide.length >> 1] ?? 8);
      for (const [a, b] of runs) {
        const c = { x1: a, x2: b, y1, y2, bg, sign, g };
        if (b - a >= 0.5 * g) cols.push(c);
        else if (lang === "japanese") slivers.push({ ...c, g: b - a });
      }
    }
    if (!cols.length) return undefined;
    const rubies = new Map<(typeof cols)[number], (typeof cols)[number][]>();
    const ruby = new Set<(typeof cols)[number]>();
    if (lang === "japanese") for (const r of [...cols, ...slivers]) {
      const base = cols.filter((b) => rubyBeside(r, b)).sort((a, b) => b.x2 - a.x2)[0];
      if (base) { ruby.add(r); const rs = rubies.get(base) ?? []; rs.push(r); rubies.set(base, rs); }
    }
    // Polarity filtering may expose little isolated art/furigana blocks beside the actual lettering. Such slivers must
    // not outvote the glyph width when fitting the crop's common pitch (as within each DB block above).
    const widest = Math.max(...cols.map((c) => c.g));
    for (let i = cols.length - 1; i >= 0; i--) if (cols[i]!.sign && cols[i]!.g < 0.5 * widest) cols.splice(i, 1);
    cols.sort((p, q) => q.x1 + q.x2 - p.x1 - p.x2);
    const gs = cols.filter((c) => !ruby.has(c)).map((c) => c.g).sort((p, q) => p - q), cw = Math.round(gs[gs.length >> 1]!);
    // ink profile down each column
    const infos = cols.map((c, order) => {
      const prof: number[] = [];
      for (let y = c.y1; y < c.y2; y++) {
        let ink = 0;
        for (let x = c.x1; x < c.x2; x++) if (!dead[y * img.w + x] && isInk(x, y, c.bg, c.sign)) ink++;
        prof.push(ink);
      }
      return { ...c, source: c, order, ruby: rubies.get(c) ?? [], sm: [] as number[], med: 1, cx: Math.round((c.x1 + c.x2) / 2), prof, first: prof.findIndex((p) => p >= 2), last: prof.findLastIndex((p) => p >= 2) };
    }).filter((c) => c.first >= 0);
    // glyph pitch (line spacing can exceed the glyph width) and where the cells start: the grid of cell boundaries that
    // falls on the least ink. Twice the pitch hits a subset of the same blank rows, so the smallest good pitch wins.
    const fit = (c: (typeof infos)[number], P: number): [number, number, number] => {
      let best: [number, number, number] = [c.first, Infinity, 0];
      for (let f = c.first; f >= c.first - Math.round(0.6 * P); f--) {
        let t = 0, n = 0;
        for (let y = f + P; y <= c.last; y += P) { t += (c.sm[Math.round(y)] ?? 0) / c.med; n++; }
        if (n === 0 || t / n < best[1] - 1e-9) best = [f, n ? t / n : 0, t];
      }
      return best;
    };
    for (const c of infos) {
      c.sm = c.prof.map((_, y) => (c.prof[y - 1] ?? 0) + 2 * c.prof[y]! + (c.prof[y + 1] ?? 0));
      const live = c.sm.filter((v) => v > 0).sort((p, q) => p - q);
      c.med = Math.max(1, live[live.length >> 1] ?? 1);
    }
    const main = infos.filter((c) => !ruby.has(c.source)), pending = infos.filter((c) => ruby.has(c.source));
    const accepted = new Set<(typeof cols)[number]>();
    const boundaries = (P: number) => main.reduce((s, c) => s + Math.max(0, Math.floor((c.last - c.first) / P)), 0);
    const cands: [number, number][] = [];
    for (let P = Math.round(1.4 * cw) / 2; P <= 1.8 * cw; P += 0.5) cands.push([P, main.reduce((s, c) => s + fit(c, P)[2], 0) / Math.max(1, boundaries(P))]);
    const lowest = Math.min(...cands.map((c) => c[1]));
    const pitch = boundaries(cw) >= 2 ? cands.find((c) => c[1] <= lowest + 0.15)![0] : cw, gap = Math.round(0.35 * pitch);
    const out: string[] = Array(infos.length).fill("");
    const cellW = Math.round(1.2 * cw), cellH = Math.round(1.1 * pitch);
    // A geometrically small full column may be ordinary narrow kana. Suppress it only after accepted ruby annotation.
    for (const c of [...main, ...pending]) {
      if (accepted.has(c.source)) continue;
      const phase = fit(c, pitch)[0], cuts: number[] = [];
      for (let i = 0; i <= Math.ceil((c.last + 1 - phase) / pitch - 0.2); i++) cuts.push(Math.round(phase + i * pitch));
      const n = cuts.length - 1, cells: Rgba[] = [], inks: number[] = [];
      // The recognizer reads what it was trained on: horizontal glyphs. Vertical lettering draws the prolonged-sound mark
      // ー (Chinese: the dash) as a thin bar and the ellipsis as a column of dots; those it reads as 1, l, |, : or nothing.
      const kinds: string[] = [];
      for (let i = 0; i < n; i++) {
        const cell: Rgba = { d: new Uint8ClampedArray(cellW * cellH * 4).fill(Math.round(c.bg)), w: cellW, h: cellH };
        for (let p = 3; p < cell.d.length; p += 4) cell.d[p] = 255;
        const top = c.y1 + cuts[i]!, rows = Math.min(cuts[i + 1]! - cuts[i]!, cellH), dy = (cellH - rows) >> 1, sx = c.cx - (cellW >> 1);
        let ix1 = cellW, ix2 = -1, iy1 = rows, iy2 = -1, ink = 0, run = 0, longest = 0;
        for (let y = 0; y < rows; y++) {
          let any = false;
          for (let x = 0; x < cellW; x++) {
            const px = sx + x, py = top + y;
            if (px < 0 || py < 0 || px >= img.w || py >= img.h || dead[py * img.w + px]) continue;
            // the other side of the surface (the halo round the lettering) stays blank: the recognizer reads plain glyphs better
            if (!c.sign || (grey(px, py) - c.bg) * c.sign >= 0) cell.d.set(img.d.subarray((py * img.w + px) * 4, (py * img.w + px) * 4 + 4), ((y + dy) * cellW + x) * 4);
            if (isInk(px, py, c.bg, c.sign)) { any = true; ink++; ix1 = Math.min(ix1, x); ix2 = Math.max(ix2, x); iy1 = Math.min(iy1, y); iy2 = Math.max(iy2, y); }
          }
          run = any ? run + 1 : 0;
          longest = Math.max(longest, run);
        }
        const bw = ix2 - ix1 + 1, bh = iy2 - iy1 + 1;
        // a bar is one unbroken stroke (unlike ！, a bar and a dot); dots are short specks spread down the cell
        kinds.push(ink > 0 && bw <= 0.3 * cw && bh >= 0.5 * pitch && ink >= 0.5 * bw * bh && longest === bh ? "bar"
          : ink > 0 && bw <= 0.45 * cw && bh >= 0.5 * pitch && longest <= 0.3 * pitch ? "dots" : "");
        cells.push(cell);
        inks.push(ink);
      }
      // the cells side by side, `g` px apart, read as one strip; each character belongs to the cell its CTC timestep falls in
      const decode = async (g: number, s?: Stat) => {
        const sw = n * (cellW + g) + g, strip: Rgba = { d: new Uint8ClampedArray(sw * cellH * 4).fill(Math.round(c.bg)), w: sw, h: cellH };
        for (let p = 3; p < strip.d.length; p += 4) strip.d[p] = 255;
        for (const [i, cell] of cells.entries()) for (let y = 0; y < cellH; y++) strip.d.set(cell.d.subarray(y * cellW * 4, (y + 1) * cellW * 4), (y * sw + g + i * (cellW + g)) * 4);
        const text = Array.from({ length: n }, () => "");
        for (const [ch, x] of await recognize(strip, lang, s)) text[Math.max(0, Math.min(n - 1, Math.floor((x * sw - g / 2) / (cellW + g))))] += ch;
        return text;
      };
      const cell = await decode(gap, stat);
      // CTC drops a glyph now and then, depending on the exact strip width ("てめぇ" read "てえ" at a gap of 0.35 pitch, "てめえ"
      // at 0.5, 0.6 and 0.2): a cell with real ink and no character is taken from another reading with different spacing
      let lost = cell.flatMap((t, i) => (!t && !kinds[i] && inks[i]! >= 0.08 * cw * pitch ? [i] : []));
      for (const g of [0.5, 0.65, 0.2]) {
        if (!lost.length) break;
        const again = await decode(Math.round(g * pitch));
        for (const i of lost) cell[i] = again[i]!;
        lost = lost.filter((i) => !cell[i]);
      }
      for (const r of c.ruby) {
        // ponytail: separated kana only; touching/ambiguous glyph groups stay unannotated rather than inventing a reading.
        const bands: [number, number][] = [];
        for (let y = r.y1; y < r.y2; y++) {
          let ink = 0;
          for (let x = r.x1; x < r.x2; x++) if (!dead[y * img.w + x] && isInk(x, y, r.bg, r.sign)) ink++;
          if (ink < 2) continue;
          const last = bands.at(-1);
          if (last && y - last[1] <= 0.25 * r.g) last[1] = y + 1; else bands.push([y, y + 1]);
        }
        if (!bands.length || bands.some(([a, b]) => b - a < 0.35 * r.g || b - a > 1.6 * r.g)) continue;
        const first = Math.floor((bands[0]![0] - c.y1 - phase) / pitch), last = Math.floor((bands.at(-1)![1] - 1 - c.y1 - phase) / pitch);
        if (first < 0 || last >= cell.length || !cell.slice(first, last + 1).every((t) => /^\p{Script=Han}+$/u.test(t))) continue;
        const size = Math.ceil(1.05 * Math.max(r.g, ...bands.map(([a, b]) => b - a))), rgap = Math.ceil(0.3 * size), sw = (size + rgap) * bands.length + rgap;
        const strip: Rgba = { d: new Uint8ClampedArray(sw * size * 4).fill(Math.round(r.bg)), w: sw, h: size };
        for (let p = 3; p < strip.d.length; p += 4) strip.d[p] = 255;
        for (const [i, [a, b]] of bands.entries()) {
          const glyph = cut(img, r.x1, a, r.x2, b), dx = rgap + i * (size + rgap) + ((size - glyph.w) >> 1), dy = (size - glyph.h) >> 1;
          for (let y = 0; y < glyph.h; y++) strip.d.set(glyph.d.subarray(y * glyph.w * 4, (y + 1) * glyph.w * 4), ((y + dy) * sw + dx) * 4);
        }
        const confidence: Stat = { sum: 0, n: 0 }, reading = (await recognize(strip, lang, confidence)).map(([t]) => t).join("");
        if (confidence.n === bands.length && confidence.sum / confidence.n >= 0.8 && (confidence.min ?? 0) >= 0.65 && /^[\p{Script=Hiragana}\p{Script=Katakana}ー]+$/u.test(reading)) {
          cell[last] += `(${reading})`;
          accepted.add(r);
        }
      }
      const text = cell.map((t, i) => (kinds[i] === "bar" ? (lang === "chinese" ? "—" : "ー") : kinds[i] === "dots" ? "…" : t)).join("").trim();
      if (text) out[c.order] = text;
    }
    return out.filter(Boolean).join("\n");
  }

  /** Text of one crop (RGBA), lines joined with \n. Each row is recognized as one strip (words of a row come back as
   * separate boxes; one run per word made a many-line Spanish bubble ~20 recognizer runs). The Korean model rarely
   * emits spaces in tight lettering ("나 이동운" came out "나이동운", read as a name), so a space also goes wherever the
   * text crosses the gap between two of the row's word boxes (never in Chinese or Japanese). Tilted text (stream chat,
   * phone UI) is rotated level and detected again first: upright crops of slanted lines overlap their neighbours and
   * read as nothing. */
  async function read(img: Rgba, lang: Lang, stat?: Stat): Promise<string> {
    let [rows, slant, boxes] = await lines(img);
    if (Math.abs(slant) > 0.05) [rows, , boxes] = await lines((img = level(img, slant)));
    return readRows(img, rows, boxes, lang, stat);
  }
  async function readRows(img: Rgba, rows: Row[], boxes: Row, lang: Lang, stat?: Stat): Promise<string> {
    if (cjk(lang)) {
      const v = await vertical(img, boxes, lang, stat);
      if (v !== undefined) return v;
    }
    const out: string[] = [];
    for (const row of rows) {
      const [x1, y1, x2, y2] = [Math.min(...row.map((b) => b[0])), Math.min(...row.map((b) => b[1])), Math.max(...row.map((b) => b[2])), Math.max(...row.map((b) => b[3]))].map(Math.round) as [number, number, number, number];
      if (x2 - x1 < 4 || y2 - y1 < 4) continue;
      const gaps = row.slice(1).map((b, i) => ((row[i]![2] + b[0]) / 2 - x1) / (x2 - x1));
      let text = "", g = 0;
      for (const [c, x] of await recognize(cut(img, x1, y1, x2, y2), lang, stat)) {
        let crossed = false;
        while (g < gaps.length && x > gaps[g]!) { g++; crossed = true; }
        if (crossed && !cjk(lang) && text && !text.endsWith(" ") && c !== " ") text += " ";
        text += c;
      }
      if (text.trim()) out.push(text.trim());
    }
    return out.join("\n");
  }

  /** Which language a crop is in: all three recognizers read it (the line detector runs once) and the one whose
   * characters are read most confidently wins. A recognizer that doesn't know the script emits little, at low
   * confidence: on the fixtures a Korean crop scores 25 from the Korean model against 0.4 (CJK) and 1.3 (Latin), a
   * Chinese or Japanese one 20 against under 1, while Spanish is read well by all three (the Latin one best). The winner's
   * reading is the text `read` would return for that language, so it comes back with the id (`<lang>\n<text>`) and the
   * caller needn't read the crop again. Chinese is read with the Japanese settings here (the vertical-bar mark differs),
   * so it comes back as its bare id. */
  async function script(img: Rgba): Promise<string> {
    let [rows, slant, boxes] = await lines(img);
    if (Math.abs(slant) > 0.05) [rows, , boxes] = await lines((img = level(img, slant)));
    const reads = {} as Record<"korean" | "latin" | "cjk", Reading>;
    for (const [model, lang] of [["korean", "korean"], ["latin", "latin"], ["cjk", "japanese"]] as const) {
      const stat = { sum: 0, n: 0 };
      reads[model] = { text: await readRows(img, rows, boxes, lang, stat), score: stat.sum };
    }
    const lang = pickLang(reads);
    return lang === "" || lang === "chinese" ? lang : `${lang}\n${reads[lang === "japanese" ? "cjk" : lang].text}`;
  }

  /** Builds the line detector and `lang`'s recognizer now (a worker does it at boot), so the first crop doesn't wait for them.
   * A session that fails to build is dropped from the caches, so the first real read builds it again instead of replaying
   * the boot-time failure. */
  const warm = (lang?: Lang) => Promise.all([
    (det ??= session("det.onnx")).catch((e) => { det = undefined; throw e; }),
    ...(lang ? [recOf(lang).catch((e) => { delete rec[cjk(lang) ? "cjk" : lang]; throw e; })] : []),
  ]).then(() => undefined);
  /** `lang: "auto"` returns the language id of the crop's text (or "") with its reading, instead of just its text, see `script`. */
  return Object.assign((img: Rgba, lang: Lang | "auto"): Promise<string> => (lang === "auto" ? script(img) : read(img, lang)), { warm });
}

export type Reading = { text: string; score: number };
const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;
/** Language from the three recognizers' readings of one crop (`score`: sum of the probabilities of its characters);
 * "" when none reads as anything. Hangul wins only if the Korean model reads it best, kana make Japanese, Han
 * characters alone Chinese, and Latin letters Latin: Han characters alone are no sign of Japanese (Korean crops read as
 * Han garbage in the CJK model: that is why confidence, not character counts, decides). */
export function pickLang(r: Record<"korean" | "latin" | "cjk", Reading>): Lang | "" {
  const best = Math.max(r.korean.score, r.latin.score, r.cjk.score);
  if (best < 1.5) return "";
  if (count(r.korean.text, /\p{Script=Hangul}/gu) >= 2 && r.korean.score >= 0.8 * best) return "korean";
  if (r.cjk.score >= 0.8 * best && count(r.cjk.text, /[\p{Script=Hiragana}\p{Script=Katakana}]/gu) >= 2) return "japanese";
  if (r.cjk.score >= 0.8 * best && count(r.cjk.text, /\p{Script=Han}/gu) >= 2) return "chinese";
  if (r.latin.score >= 0.8 * best && count(r.latin.text, /\p{L}/gu) >= 2) return "latin";
  return "";
}
