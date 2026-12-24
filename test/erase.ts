import { cleaner } from "../src/clean";
import type { Job } from "../src/clean";
import type { Mask } from "../src/pixels";

/** A balloon net mask that walls nothing: the page's own outlines bound the flood. */
export const everywhere = (w: number, h: number): Mask => ({ x: 0, y: 0, w, h, m: new Uint8Array(w * h).fill(1) });

/** A balloon net mask of the rectangle from (x1, y1) to (x2, y2). */
export const rectMask = (x1: number, y1: number, x2: number, y2: number): Mask => ({ x: x1, y: y1, w: x2 - x1, h: y2 - y1, m: new Uint8Array((x2 - x1) * (y2 - y1)).fill(1) });

/** Erase `jobs` from `img` in place in one go: plan every job, paint, then finish (the pipeline's order). */
export async function clean(img: Parameters<typeof cleaner>[0], jobs: Job[], opts: Parameters<typeof cleaner>[1]) {
  const c = cleaner(img, opts), inside = everywhere(img.width, img.height), plans = jobs.map((j) => c.plan({ inside, ...j }));
  c.paint(plans);
  return { cleaned: plans.map((p) => p.out), finished: c.finish(plans) };
}
