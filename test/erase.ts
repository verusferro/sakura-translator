import { cleaner } from "../src/clean";
import type { Job } from "../src/clean";

/** Erase `jobs` from `img` in place in one go: plan every job, paint, then finish (the pipeline's order). */
export async function clean(img: Parameters<typeof cleaner>[0], jobs: Job[], opts: Parameters<typeof cleaner>[1]) {
  const c = cleaner(img, opts), plans = jobs.map(c.plan);
  c.paint(plans);
  return { cleaned: plans.map((p) => p.out), finished: c.finish(plans) };
}
