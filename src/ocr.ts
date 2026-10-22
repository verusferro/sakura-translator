// On-device OCR: PP-OCRv5 mobile (Apache-2.0) line detector + Korean, Latin (Spanish) or Japanese (the Chinese/Japanese
// model) recognizer, single-thread WASM inside detector-worker.ts. Replaced the vision-model reader: same accuracy on
// 60 bubbles (Korean 11.7% vs 12.4% character error, Spanish 11.8% vs 11.2%) in 0.15–0.25 s per bubble instead of a
// 1.1–3 s network round trip.
import * as ort from "onnxruntime-web/wasm";

export type Lang = "korean" | "latin" | "japanese";
type Rgba = { d: Uint8Array | Uint8ClampedArray; w: number; h: number };
type Row = [number, number, number, number][];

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

/** `base`: URL of the ocr/ dir holding det.onnx, rec-<lang>.onnx and dict-<lang>.txt. */
export function createOcr(base: string) {
  const session = (f: string) => fetch(base + f).then((r) => r.arrayBuffer()).then((b) => ort.InferenceSession.create(new Uint8Array(b), { executionProviders: ["wasm"] }));
  let det: Promise<ort.InferenceSession> | undefined;
  const rec: Partial<Record<Lang, Promise<[ort.InferenceSession, string[]]>>> = {};
  const recOf = (lang: Lang) =>
    (rec[lang] ??= Promise.all([session(`rec-${lang}.onnx`), fetch(`${base}dict-${lang}.txt`).then((r) => r.text()).then((t) => t.replace(/\n$/, "").split("\n"))]));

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
  async function recognize(img: Rgba, lang: Lang): Promise<[string, number][]> {
    const [s, chars] = await recOf(lang);
    const W = Math.min(3200, Math.max(16, Math.round((48 * img.w) / img.h)));
    const out = await s.run({ [s.inputNames[0]!]: tensor(resize(img, W, 48), [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]) });
    const o = out[s.outputNames[0]!]!, [, T, C] = o.dims as number[], p = o.data as Float32Array;
    // CTC greedy decode: index 0 is blank, the last extra index is a space
    const text: [string, number][] = [];
    let last = 0;
    for (let t = 0; t < T!; t++) {
      let best = 0;
      for (let c = 1; c < C!; c++) if (p[t * C! + c]! > p[t * C! + best]!) best = c;
      if (best && best !== last) text.push([best - 1 < chars.length ? chars[best - 1]! : " ", (t + 0.5) / T!]);
      last = best;
    }
    return text;
  }

  /** Japanese set vertically: columns run top to bottom, right to left. Returns undefined when the crop isn't vertical.
   * Detector boxes that stack up (a column split in two, or one box per glyph or per row of a few columns) form a
   * block; a block much taller than wide is vertical text, and the ink splits it into columns (slivers narrower than
   * half a glyph, like furigana, are dropped). Each column becomes a strip of glyph cells separated by blank gaps
   * (CTC merges repeated glyphs that touch), so the horizontal recognizer sees upright glyphs in reading order. */
  async function vertical(img: Rgba, boxes: Row): Promise<string | undefined> {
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
    // columns of every block: glyph size = median short side of its boxes; ink gaps of ≥ 0.12 glyph split the block
    const cols: { x1: number; x2: number; y1: number; y2: number; bg: number; g: number }[] = [];
    for (const k of tall) {
      const sides = k.m.map((b) => Math.min(w(b), h(b))).sort((p, q) => p - q), g = Math.max(8, sides[sides.length >> 1]!);
      const [x1, y1, x2, y2] = [Math.max(0, Math.floor(k.u[0])), Math.max(0, Math.floor(k.u[1] - 0.5 * g)), Math.min(img.w, Math.ceil(k.u[2])), Math.min(img.h, Math.ceil(k.u[3] + 0.5 * g))];
      const edge: number[] = [];
      for (let x = x1; x < x2; x++) edge.push(grey(x, y1), grey(x, y2 - 1));
      for (let y = y1; y < y2; y++) edge.push(grey(x1, y), grey(x2 - 1, y));
      const bg = edge.sort((p, q) => p - q)[edge.length >> 1] ?? 255;
      const runs: [number, number][] = [], gapMin = Math.max(2, Math.round(0.12 * g));
      let start = -1, end = 0, zero = 0;
      for (let x = x1; x <= x2; x++) {
        let ink = 0;
        if (x < x2) for (let y = y1; y < y2; y++) if (Math.abs(grey(x, y) - bg) > 60) ink++;
        if (ink >= 2) { if (start < 0) start = x; end = x + 1; zero = 0; }
        else if (start >= 0 && (x === x2 || ++zero >= gapMin)) { runs.push([start, end]); start = -1; }
      }
      for (const [a, b] of runs) if (b - a >= 0.5 * g) cols.push({ x1: a, x2: b, y1, y2, bg, g });
    }
    if (!cols.length) return undefined;
    cols.sort((p, q) => q.x1 + q.x2 - p.x1 - p.x2);
    const gs = cols.map((c) => c.g).sort((p, q) => p - q), cw = Math.round(gs[gs.length >> 1]!);
    // ink profile down each column
    const infos = cols.map((c) => {
      const prof: number[] = [];
      for (let y = c.y1; y < c.y2; y++) {
        let ink = 0;
        for (let x = c.x1; x < c.x2; x++) if (Math.abs(grey(x, y) - c.bg) > 60) ink++;
        prof.push(ink);
      }
      return { ...c, cx: Math.round((c.x1 + c.x2) / 2), prof, first: prof.findIndex((p) => p >= 2), last: prof.findLastIndex((p) => p >= 2) };
    }).filter((c) => c.first >= 0);
    // glyph pitch down the column (line spacing can exceed the glyph width): the lag where the ink profiles repeat
    const ac = (lag: number) => infos.reduce((s, c) => s + c.prof.reduce((t, p, y) => t + p * (c.prof[y + lag] ?? 0), 0), 0);
    const lags: number[] = [];
    for (let lag = Math.round(0.6 * cw); lag <= Math.round(1.8 * cw); lag++) lags.push(lag);
    const scores = lags.map(ac), best = Math.max(...scores);
    const pitch = lags[scores.findIndex((s) => s >= 0.9 * best)] ?? cw, gap = Math.round(0.35 * pitch);
    const out: string[] = [];
    for (const c of infos) {
      const n = Math.max(1, Math.round((c.last + 1 - c.first - 0.85 * pitch) / pitch) + 1);
      const sw = n * (cw + gap) + gap, strip: Rgba = { d: new Uint8ClampedArray(sw * pitch * 4).fill(Math.round(c.bg)), w: sw, h: pitch };
      for (let p = 3; p < strip.d.length; p += 4) strip.d[p] = 255;
      for (let i = 0; i < n; i++) {
        const sy = c.y1 + c.first + i * pitch - Math.round(0.05 * pitch), sx = c.cx - (cw >> 1);
        for (let y = 0; y < pitch; y++) for (let x = 0; x < cw; x++) {
          const px = sx + x, py = sy + y;
          if (px < 0 || py < 0 || px >= img.w || py >= img.h) continue;
          strip.d.set(img.d.subarray((py * img.w + px) * 4, (py * img.w + px) * 4 + 4), (y * sw + gap + i * (cw + gap) + x) * 4);
        }
      }
      const text = (await recognize(strip, "japanese")).map(([ch]) => ch).join("").trim();
      if (text) out.push(text);
    }
    return out.join("\n");
  }

  /** Text of one crop (RGBA), lines joined with \n. Each row is recognized as one strip (words of a row come back as
   * separate boxes; one run per word made a many-line Spanish bubble ~20 recognizer runs). The Korean model rarely
   * emits spaces in tight lettering ("나 이동운" came out "나이동운", read as a name), so a space also goes wherever the
   * text crosses the gap between two of the row's word boxes. Tilted text (stream chat, phone UI) is rotated level
   * and detected again first: upright crops of slanted lines overlap their neighbours and read as nothing. */
  return async (img: Rgba, lang: Lang): Promise<string> => {
    const out: string[] = [];
    let [rows, slant, boxes] = await lines(img);
    if (Math.abs(slant) > 0.05) [rows, , boxes] = await lines((img = level(img, slant)));
    if (lang === "japanese") {
      const v = await vertical(img, boxes);
      if (v !== undefined) return v;
    }
    for (const row of rows) {
      const [x1, y1, x2, y2] = [Math.min(...row.map((b) => b[0])), Math.min(...row.map((b) => b[1])), Math.max(...row.map((b) => b[2])), Math.max(...row.map((b) => b[3]))].map(Math.round) as [number, number, number, number];
      if (x2 - x1 < 4 || y2 - y1 < 4) continue;
      const gaps = row.slice(1).map((b, i) => ((row[i]![2] + b[0]) / 2 - x1) / (x2 - x1));
      let text = "", g = 0;
      for (const [c, x] of await recognize(cut(img, x1, y1, x2, y2), lang)) {
        let crossed = false;
        while (g < gaps.length && x > gaps[g]!) { g++; crossed = true; }
        if (crossed && text && !text.endsWith(" ") && c !== " ") text += " ";
        text += c;
      }
      if (text.trim()) out.push(text.trim());
    }
    return out.join("\n");
  };
}
