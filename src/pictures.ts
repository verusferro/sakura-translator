// Panel pictures for the voice request (pipeline.ts `Env.pictures`): one crop per panel that holds an item, a red numbered box per item,
// JPEG quality 85, longest side 1600. The crops and tags follow fixtures/scratch/voice2/pics.py and panel_pics.py.
import type { Img } from "./pipeline";
import type { Box } from "./pixels";

const share = (a: Box, b: Box) => Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)) * Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
const area = (a: Box) => Math.max(0, a.x2 - a.x1) * Math.max(0, a.y2 - a.y1);
const union = (a: Box, b: Box): Box => ({ x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1), x2: Math.max(a.x2, b.x2), y2: Math.max(a.y2, b.y2) });

/** One crop per panel that holds an item: the panel frame (or the whole page for items in no panel), grown over its items, in panel order. */
export function cropsOf(width: number, height: number, items: { box: Box }[], panels: Box[]): Box[] {
  const assigned = items.map(({ box }) => {
    let best: [number, number, number] = [0, 0, 0];
    for (const [i, f] of panels.entries()) {
      const r: [number, number, number] = [share(box, f), -area(f), i + 1];
      if (r[0] > best[0] || (r[0] === best[0] && (r[1] > best[1] || (r[1] === best[1] && r[2] > best[2])))) best = r;
    }
    return best[0] > 0 ? best[2] : 0;
  });
  return [...new Set(assigned)].sort((a, b) => a - b).flatMap((n) => {
    if (n === 0) return [{ x1: 0, y1: 0, x2: width, y2: height }];
    let r = { ...panels[n - 1]! };
    items.forEach(({ box }, i) => { if (assigned[i] === n) r = union(r, { x1: box.x1 - 6, y1: box.y1 - 34, x2: box.x2 + 24, y2: box.y2 + 6 }); });
    const rect = { x1: Math.max(0, Math.trunc(r.x1)), y1: Math.max(0, Math.trunc(r.y1)), x2: Math.min(width, Math.trunc(r.x2)), y2: Math.min(height, Math.trunc(r.y2)) };
    return rect.x2 > rect.x1 && rect.y2 > rect.y1 ? [rect] : [];
  });
}

/** Draws the panel crops from the page's pixels as JPEG (base64) with a red box and numbered tag per item. */
export async function drawPictures(img: Img, items: { id: number; box: Box }[], panels: Box[]): Promise<string[]> {
  const out: string[] = [], size = Math.max(18, Math.floor(img.width / 40));
  for (const rect of cropsOf(img.width, img.height, items, panels)) {
    const w = rect.x2 - rect.x1, h = rect.y2 - rect.y1, pixels = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      const at = ((rect.y1 + y) * img.width + rect.x1) * 4;
      pixels.set(img.data.subarray(at, at + w * 4), y * w * 4);
    }
    const cv = new OffscreenCanvas(w, h), cx = cv.getContext("2d")!;
    cx.putImageData(new ImageData(pixels, w, h), 0, 0);
    cx.font = `${size}px sans-serif`; cx.textBaseline = "top";
    for (const { id, box } of items) {
      const x1 = box.x1 - rect.x1, y1 = box.y1 - rect.y1, x2 = box.x2 - rect.x1, y2 = box.y2 - rect.y1;
      cx.strokeStyle = "#e60000"; cx.lineWidth = 2; cx.strokeRect(x1, y1, x2 - x1, y2 - y1);
      const label = String(id), tw = Math.ceil(cx.measureText(label).width) + 8, th = size + 8;
      const lx = Math.min(Math.max(box.x2 - tw / 2, 0), img.width - tw) - rect.x1, ly = Math.max(box.y1 - th, 0) - rect.y1;
      cx.fillStyle = "#e60000"; cx.fillRect(lx, ly, tw, th);
      cx.fillStyle = "#fff"; cx.fillText(label, lx + 4, ly + 4);
    }
    const side = Math.max(w, h);
    let pic = cv;
    if (side > 1600) {
      const k = 1600 / side; pic = new OffscreenCanvas(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)));
      pic.getContext("2d")!.drawImage(cv, 0, 0, pic.width, pic.height);
    }
    const bytes = new Uint8Array(await (await pic.convertToBlob({ type: "image/jpeg", quality: 0.85 })).arrayBuffer());
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    out.push(btoa(s));
  }
  return out;
}
