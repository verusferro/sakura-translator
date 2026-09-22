// Cutting long webtoon strips into chunks without slicing through speech bubbles.
// Works on raw RGBA (ImageData.data in the extension, sharp raw output in the spike).

type Pixels = Uint8Array | Uint8ClampedArray;

/** Middle rows of runs of visually flat rows (panel gutters). */
export function gutterRows(rgba: Pixels, width: number, height: number, minRun = 8, tol = 12): number[] {
  const out: number[] = [];
  let runStart = -1;
  for (let y = 0; y <= height; y++) {
    let flat = false;
    if (y < height) {
      let lo = 255, hi = 0;
      for (let x = 0, i = y * width * 4; x < width; x += 2, i += 8) {
        const l = (rgba[i]! * 77 + rgba[i + 1]! * 150 + rgba[i + 2]! * 29) >> 8;
        if (l < lo) lo = l;
        if (l > hi) hi = l;
      }
      flat = hi - lo <= tol;
    }
    if (flat && runStart < 0) runStart = y;
    if (!flat && runStart >= 0) {
      if (y - runStart >= minRun) out.push((runStart + y) >> 1);
      runStart = -1;
    }
  }
  return out;
}

/** Chunk boundaries [0, c1, ..., height]: cut at the gutter nearest `target` px after the previous cut; hard cut if none within ±slack. */
export function planCuts(gutters: number[], height: number, target = 2500, slack = 600): number[] {
  const cuts = [0];
  let last = 0;
  while (height - last > target + slack) {
    const want = last + target;
    let best = -1;
    for (const g of gutters) {
      if (g > want - slack && g < want + slack && (best < 0 || Math.abs(g - want) < Math.abs(best - want))) best = g;
    }
    // ponytail: hard cut can split a bubble; overlap + IoU dedupe goes here if the spike shows it matters
    last = best < 0 ? want : best;
    cuts.push(last);
  }
  cuts.push(height);
  return cuts;
}
