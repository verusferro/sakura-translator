// Background event page: fetch + decode images, run the pipeline one image at a time, cache results,
// keep per-series context (last lines + glossary) so names and tone carry across chapters.
import "./ext";
import type { Msg, TranslateReply } from "./ext";
import { translateImage, type Context, type Env, type Img, type Settings, type Unit } from "./pipeline";
import { createDetector } from "./detector";
import { DEFAULTS } from "./settings";
import type { Box } from "./pixels";

const CACHE_VERSION = 1; // bump when the pipeline output changes

let detect: Env["detect"] | null = null;
async function detector() {
  detect ??= await createDetector(new Uint8Array(await (await fetch(browser.runtime.getURL("models/detector.onnx"))).arrayBuffer()), browser.runtime.getURL("ort/"));
  return detect;
}

/** fetch with exponential backoff + jitter on network errors and 5xx (the manhwa site's Cloudflare 520s) */
async function get(url: string, tries = 6): Promise<Response> {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return r;
      if (i >= tries - 1 || r.status < 500) throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      if (i >= tries - 1) throw e;
    }
    await new Promise((res) => setTimeout(res, 1000 * 2 ** i * (0.75 + Math.random() / 2)));
  }
}

async function decode(url: string): Promise<ImageData> {
  const bmp = await createImageBitmap(await (await get(url)).blob());
  const cv = new OffscreenCanvas(bmp.width, bmp.height);
  const cx = cv.getContext("2d")!;
  cx.drawImage(bmp, 0, 0);
  bmp.close();
  return cx.getImageData(0, 0, cv.width, cv.height);
}

async function jpeg(img: Img, b: Box, outlines: Box[] = []): Promise<string> {
  const x1 = Math.max(0, b.x1), y1 = Math.max(0, b.y1), x2 = Math.min(img.width, b.x2), y2 = Math.min(img.height, b.y2);
  const cv = new OffscreenCanvas(Math.max(1, x2 - x1), Math.max(1, y2 - y1));
  const cx = cv.getContext("2d")!;
  // pipeline images are ImageData (decode() above); the dirty rect copies just the region
  cx.putImageData(img as ImageData, -x1, -y1, x1, y1, x2 - x1, y2 - y1);
  cx.strokeStyle = "red";
  cx.lineWidth = 3;
  for (const o of outlines) cx.strokeRect(o.x1 - x1, o.y1 - y1, o.x2 - o.x1, o.y2 - o.y1);
  const bytes = new Uint8Array(await (await cv.convertToBlob({ type: "image/jpeg", quality: 0.85 })).arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Series key: the page URL without its last path segment (…/webtoon/<slug>/chapter-12 → …/webtoon/<slug>). */
const series = (page: string) => { const u = new URL(page); return u.origin + u.pathname.replace(/\/[^/]*\/?$/, ""); };

let queue: Promise<unknown> = Promise.resolve();
async function translate(src: string, page: string): Promise<TranslateReply> {
  const key = `tl${CACHE_VERSION}:${src}`;
  const hit = (await browser.storage.local.get(key))[key];
  if (hit) return { units: hit as Unit[] }; // written by this function below
  const run = queue.then(async () => {
    const stored = (await browser.storage.local.get("settings")).settings as Partial<Settings> | undefined;
    const settings = { ...DEFAULTS, ...stored };
    if (!settings.orKey) throw new Error("No OpenRouter key: open the extension's options");
    const ctxKey = `ctx:${series(page)}`;
    const ctx = ((await browser.storage.local.get(ctxKey))[ctxKey] as Context | undefined) ?? { previous: [], glossary: {} };
    const env: Env = { detect: await detector(), jpeg, settings, log: (m) => console.log(`[translator] ${m}`) };
    const units = await translateImage(env, await decode(src), ctx);
    await browser.storage.local.set({ [key]: units, [ctxKey]: ctx });
    return units;
  });
  queue = run.catch(() => undefined); // one image at a time; a failure doesn't block the next
  try {
    return { units: await run };
  } catch (e) {
    return { error: String(e instanceof Error ? e.message : e) };
  }
}

browser.runtime.onMessage.addListener((msg: Msg) => (msg.type === "translate" ? translate(msg.src, msg.page) : undefined));
