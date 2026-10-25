// AOT inpainting planner: crops around the masked pixels, runs the net on each crop, pastes back only the masked pixels.
import type { InpaintFn } from "./aot";
import { bounds, type Box, type Mask } from "./pixels";

/** Real image pixels kept around the masked ones: the net rebuilds the art from them. */
const CONTEXT = 32;
/** The net's reflection padding fails on 64 px crops (72 works); inpainters in other tools use 128. */
const MIN_SIDE = 128;
export type Inpainter = { run: InpaintFn; /** longest crop side: 512 on desktop, less where memory is tight */ maxSide: number };

/**
 * Repaint every set pixel of `masks` in `px` (RGBA, w × h, changed in place). Masks within 2 × CONTEXT / 2 of each
 * other share their crops; a group wider than a crop is tiled, each tile repainting only its own core (the next tile
 * then sees the finished one as context). Crops stay inside the page, so context is always real pixels. Sides are
 * multiples of 8, at least MIN_SIDE and at most `net.maxSide`. Groups run concurrently: a worker pool takes them in
 * turn. Every group runs to completion before the result is returned, and a failed group (a net error on any of its crops)
 * restores the pixels it had pasted and fails only its own masks: `failed` holds their indices in `masks`, `errors` the
 * messages. `crops`: the number of crops run.
 */
export async function inpaint(px: Uint8Array | Uint8ClampedArray, w: number, h: number, masks: Mask[], net: Inpainter): Promise<{ crops: number; failed: Set<number>; errors: string[] }> {
  const groups = masks.flatMap((m, id) => { const b = bounds(m); return b ? [{ ...b, ids: [id] }] : []; });
  const near = (a: Box, b: Box) => a.x1 - CONTEXT / 2 < b.x2 + CONTEXT / 2 && a.x2 + CONTEXT / 2 > b.x1 - CONTEXT / 2 && a.y1 - CONTEXT / 2 < b.y2 + CONTEXT / 2 && a.y2 + CONTEXT / 2 > b.y1 - CONTEXT / 2;
  for (let merged = true; merged; ) {
    merged = false;
    for (let i = 0; i < groups.length && !merged; i++)
      for (let j = i + 1; j < groups.length && !merged; j++) {
        const a = groups[i]!, b = groups[j]!;
        if (!near(a, b)) continue;
        groups[i] = { x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1), x2: Math.max(a.x2, b.x2), y2: Math.max(a.y2, b.y2), ids: [...a.ids, ...b.ids] };
        groups.splice(j, 1);
        merged = true;
      }
  }
  const cap = net.maxSide - 2 * CONTEXT;
  // a side of `len` around the span [a, b), at least MIN_SIDE, a multiple of 8, inside the page of size `max`
  const side = (a: number, b: number, max: number) => {
    const len = Math.min(Math.floor(max / 8) * 8, Math.max(MIN_SIDE, Math.ceil((b - a + 2 * CONTEXT) / 8) * 8));
    return [Math.max(0, Math.min(max - len, Math.round((a + b) / 2 - len / 2))), len] as const;
  };
  const settled = await Promise.allSettled(groups.map(async (g) => {
    let crops = 0;
    const before = new Map<number, [number, number, number]>(); // original RGB of every pasted pixel, to undo a failed group
    try {
      const nx = Math.ceil((g.x2 - g.x1) / cap), ny = Math.ceil((g.y2 - g.y1) / cap);
      for (let ty = 0; ty < ny; ty++)
        for (let tx = 0; tx < nx; tx++) {
          const core: Box = {
            x1: g.x1 + Math.round(((g.x2 - g.x1) * tx) / nx), x2: g.x1 + Math.round(((g.x2 - g.x1) * (tx + 1)) / nx),
            y1: g.y1 + Math.round(((g.y2 - g.y1) * ty) / ny), y2: g.y1 + Math.round(((g.y2 - g.y1) * (ty + 1)) / ny),
          };
          const [cx, cw] = side(core.x1, core.x2, w), [cy, ch] = side(core.y1, core.y2, h);
          if (cw < 72 || ch < 72) throw new Error(`page too small to inpaint (${w}×${h})`);
          // every masked pixel of the crop is a hole for the net (a neighbour's too), but only this core's get pasted
          const mask = new Uint8Array(cw * ch), paste: number[] = [];
          for (const m of masks)
            for (let p = 0; p < m.m.length; p++) {
              if (!m.m[p]) continue;
              const x = m.x + (p % m.w) - cx, y = m.y + ((p / m.w) | 0) - cy;
              if (x < 0 || y < 0 || x >= cw || y >= ch || mask[y * cw + x]) continue;
              mask[y * cw + x] = 1;
              if (x + cx >= core.x1 && x + cx < core.x2 && y + cy >= core.y1 && y + cy < core.y2) paste.push(y * cw + x);
            }
          if (!paste.length) continue;
          const rgb = new Uint8Array(cw * ch * 3);
          for (let y = 0; y < ch; y++)
            for (let x = 0; x < cw; x++) { const i = ((cy + y) * w + cx + x) * 4, o = (y * cw + x) * 3; rgb[o] = px[i]!; rgb[o + 1] = px[i + 1]!; rgb[o + 2] = px[i + 2]!; }
          const out = await net.run({ rgb, mask, width: cw, height: ch });
          crops++;
          for (const q of paste) {
            const i = ((cy + ((q / cw) | 0)) * w + cx + (q % cw)) * 4;
            if (!before.has(i)) before.set(i, [px[i]!, px[i + 1]!, px[i + 2]!]);
            px[i] = out[q * 3]!; px[i + 1] = out[q * 3 + 1]!; px[i + 2] = out[q * 3 + 2]!;
          }
        }
    } catch (e) {
      for (const [i, c] of before) { px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; }
      throw e;
    }
    return crops;
  }));
  const failed = new Set<number>(), errors: string[] = [];
  let crops = 0;
  settled.forEach((r, k) => {
    if (r.status === "fulfilled") crops += r.value;
    else { for (const id of groups[k]!.ids) failed.add(id); errors.push(String(r.reason)); }
  });
  return { crops, failed, errors };
}
