// On-device OCR: PP-OCRv5 mobile (Apache-2.0) line detector + Korean or Latin (Spanish) recognizer, single-thread
// WASM inside detector-worker.ts. Replaced the vision-model reader: same accuracy on 60 bubbles (Korean 11.7% vs
// 12.4% character error, Spanish 11.8% vs 11.2%) in 0.15–0.25 s per bubble instead of a 1.1–3 s network round trip.
import * as ort from "onnxruntime-web/wasm";

export type Lang = "korean" | "latin";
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
  async function lines(img: Rgba): Promise<[Row[], number]> {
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
    return [rows.sort((a, c) => a[0]![1] - c[0]![1]).map((r) => r.sort((a, c) => a[0] - c[0])), slants[slants.length >> 1] ?? 0];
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

  /** Text of one crop (RGBA), lines joined with \n. Each row is recognized as one strip (words of a row come back as
   * separate boxes; one run per word made a many-line Spanish bubble ~20 recognizer runs). The Korean model rarely
   * emits spaces in tight lettering ("나 이동운" came out "나이동운", read as a name), so a space also goes wherever the
   * text crosses the gap between two of the row's word boxes. Tilted text (stream chat, phone UI) is rotated level
   * and detected again first: upright crops of slanted lines overlap their neighbours and read as nothing. */
  return async (img: Rgba, lang: Lang): Promise<string> => {
    const out: string[] = [];
    let [rows, slant] = await lines(img);
    if (Math.abs(slant) > 0.05) [rows] = await lines((img = level(img, slant)));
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
