// Pixel resampling and rotation for the OCR crops and the panel net's page input. No onnxruntime import: charspot.ts and background.ts share it.
import { luma, type Box } from "./pixels";

export type Rgba = { d: Uint8Array | Uint8ClampedArray; w: number; h: number };
/** The panel net's input sheet, px: 640 high × 480 wide, stride 4 (not tuned: model contract, training `fit`). */
export const PANEL_INPUT = { h: 640, w: 480, stride: 4 } as const;
/**
 * The panel net's input: the page scaled to fit `PANEL_INPUT`, anchored top-left and padded right and bottom with 255 as training's `fit` does, as one grey
 * channel in -1..1, row by row. Shrinking takes the area average (`cv2.INTER_AREA`); enlarging takes the nearest sample.
 */
export function panelInput(page: { data: Uint8Array | Uint8ClampedArray; width: number; height: number }): Float32Array {
  // Python's round: half to even, as training's fit builds the sheet.
  const rounded = (v: number) => { const f = Math.floor(v), d = v - f; return d > 0.5 || (d === 0.5 && (f & 1)) ? f + 1 : f; };
  const { data, width: sw, height: sh } = page, s = Math.min(PANEL_INPUT.h / sh, PANEL_INPUT.w / sw), w = rounded(sw * s), h = rounded(sh * s);
  const out = new Float32Array(PANEL_INPUT.h * PANEL_INPUT.w).fill(1); // padded 255 -> +1
  const grey = (x: number, y: number) => { const i = (y * sw + x) * 4; return luma(data[i]!, data[i + 1]!, data[i + 2]!); };
  const sx = sw / w, sy = sh / h;
  if (sx < 1 || sy < 1) {
    for (let y = 0; y < h; y++) {
      const iy = Math.min(sh - 1, Math.floor((y + 0.5) * sy));
      for (let x = 0; x < w; x++) out[y * PANEL_INPUT.w + x] = grey(Math.min(sw - 1, Math.floor((x + 0.5) * sx)), iy) / 127.5 - 1;
    }
    return out;
  }
  for (let y = 0; y < h; y++) {
    const fy0 = y * sy, fy1 = (y + 1) * sy, y0 = Math.floor(fy0), y1 = Math.min(sh - 1, Math.ceil(fy1) - 1);
    for (let x = 0; x < w; x++) {
      const fx0 = x * sx, fx1 = (x + 1) * sx, x0 = Math.floor(fx0), x1 = Math.min(sw - 1, Math.ceil(fx1) - 1);
      let sum = 0;
      for (let iy = y0; iy <= y1; iy++) {
        const wy = Math.min(iy + 1, fy1) - Math.max(iy, fy0);
        for (let ix = x0; ix <= x1; ix++) sum += grey(ix, iy) * (Math.min(ix + 1, fx1) - Math.max(ix, fx0)) * wy;
      }
      out[y * PANEL_INPUT.w + x] = Math.min(255, Math.max(0, Math.round(sum / (sx * sy)))) / 127.5 - 1;
    }
  }
  return out;
}

export function resize(s: Rgba, w: number, h: number): Rgba {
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
export function resample(s: Rgba, w: number, h: number, taps: (n: number, m: number) => Tap[]): Rgba {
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
export const kernel = (radius: number, f: (x: number) => number) => (n: number, m: number): Tap[] => Array.from({ length: m }, (_, o) => {
  const scale = Math.max(1, n / m), c = ((o + 0.5) * n) / m - 0.5, i = Math.max(0, Math.floor(c - radius * scale)), end = Math.min(n - 1, Math.ceil(c + radius * scale));
  const t = Array.from({ length: end - i + 1 }, (_, j) => f((i + j - c) / scale)), sum = t.reduce((a, b) => a + b, 0);
  return { i, t: t.map((v) => v / sum) };
});
/** Triangle (bilinear) taps that widen when shrinking, like PIL/ImageMagick. */
export const triangle = kernel(1, (x) => Math.max(0, 1 - Math.abs(x)));
/** PIL's bicubic (a = -0.5), which CharSpot's crops were resized with. */
export const cubic = kernel(2, (x) => { const a = Math.abs(x); return a < 1 ? (1.5 * a - 2.5) * a * a + 1 : a < 2 ? ((-0.5 * a + 2.5) * a - 4) * a + 2 : 0; });
const lanczos = kernel(3, (x) => (x === 0 ? 1 : Math.abs(x) >= 3 ? 0 : (3 * Math.sin(Math.PI * x) * Math.sin((Math.PI * x) / 3)) / (Math.PI * x) ** 2));
const gauss = kernel(4.5, (x) => Math.exp(-(x * x) / 4.5)); // σ = 1.5 px
/** A line for the CJK recognizer. Small lettering (a vertical column's cells are ~25 px against the model's 48) is
 * enlarged; bilinear blurs away the hairline strokes of mincho type that tell 岩 from 台. Lanczos plus a light unsharp
 * mask (only when enlarging; amounts 0.3–1 read 岩, from 0.7 つ starts reading っ and from 1 己 reads 已) keeps them. */
export function cjkLine(s: Rgba, w: number, h: number): Rgba {
  const r = resample(s, w, h, lanczos);
  if (h <= s.h) return r;
  const b = resample(r, w, h, gauss);
  for (let p = 0; p < r.d.length; p++) if (p % 4 < 3) r.d[p] = r.d[p]! + 0.5 * (r.d[p]! - b.d[p]!);
  return r;
}
export const cut = (s: Rgba, x1: number, y1: number, x2: number, y2: number): Rgba => {
  const w = x2 - x1, h = y2 - y1, d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) d.set(s.d.subarray(((y1 + y) * s.w + x1) * 4, ((y1 + y) * s.w + x2) * 4), y * w * 4);
  return { d, w, h };
};
// rotate so that direction `a` (radians, y down) becomes horizontal; canvas grows to fit, edges clamp
export function level(s: Rgba, a: number): Rgba {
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
/** `b`, a box in `lv` = level(`s`, `a`), as the box of its corners in `s` (the same mapping `level` samples through). */
export function unlevel(b: Box, s: Rgba, lv: Rgba, a: number): Box {
  const c = Math.cos(a), n = Math.sin(a), xs: number[] = [], ys: number[] = [];
  for (const [x, y] of [[b.x1, b.y1], [b.x2, b.y1], [b.x1, b.y2], [b.x2, b.y2]] as const) {
    const u = x - lv.w / 2, v = y - lv.h / 2;
    xs.push(s.w / 2 + u * c - v * n); ys.push(s.h / 2 + u * n + v * c);
  }
  return { x1: Math.max(0, Math.floor(Math.min(...xs))), y1: Math.max(0, Math.floor(Math.min(...ys))), x2: Math.min(s.w, Math.ceil(Math.max(...xs))), y2: Math.min(s.h, Math.ceil(Math.max(...ys))) };
}

/** Two 32-bit mixes of a model input's words: the same input gets the same answer (`memo`). */
export const fingerprint = (data: ArrayBufferView): string => {
  const words = new Uint32Array(data.buffer, data.byteOffset, data.byteLength >> 2);
  let a = 0x811c9dc5, b = 0x9747b28c;
  for (let i = 0; i < words.length; i++) {
    a = Math.imul(a ^ words[i]!, 0x01000193); a ^= a >>> 15;
    b = Math.imul(b ^ words[i]!, 0x5bd1e995); b ^= b >>> 13;
  }
  return `${a >>> 0}.${b >>> 0}`;
};
