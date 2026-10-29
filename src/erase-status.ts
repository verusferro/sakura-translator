// What the options page shows for a downloaded model: manga-ocr's (`jocr`) and the erase models' (`erase`: the LaMa download and, as a
// second line, the text-mask model that is only fetched when the first see-through caption needs it).
import { cachedModel, hasModel, type ModelFile, type Store } from "./models";
import type { MangaStatus } from "./manga-ocr";

/** Stored under `erase`: LaMa's state, and `text` for the text-mask model (absent: not needed yet). */
export type EraseStatus = MangaStatus & { text?: MangaStatus };

/** `write` receives every status change; download progress is passed on at most 4 times a second (`now`: the clock). */
export function throttled(write: (s: MangaStatus) => void, now: () => number = Date.now) {
  let shown = 0;
  return (s: MangaStatus) => {
    // not tuned: 250 ms = 4 status writes a second at most, a UI refresh rate (no page or data decides it); test: lama.test.ts "the erase status goes downloading, ready ..." / "ensureModel ... the writer throttles progress only"
    if (s.state === "downloading" && now() - shown < 250) return;
    shown = now();
    write(s);
  };
}

/**
 * `write` receives the whole erase status after every change (progress throttled, see `throttled`).
 * ponytail: the state lives in the background page only; a restart rebuilds it from what is stored (`ready` lines).
 */
export function createEraseStatus(write: (s: EraseStatus) => void, now: () => number = Date.now) {
  let lama: MangaStatus | undefined, text: MangaStatus | undefined;
  const publish = throttled(() => write({ ...(lama ?? { state: "ready" as const }), ...(text ? { text } : {}) }), now);
  return {
    lama(s: MangaStatus) { lama = s; publish(s); },
    text(s: MangaStatus) { text = s; publish(s); },
  };
}

/**
 * Make sure every file of `files` is stored, reporting `ready` at once when they are, else `downloading` progress over all of them (one
 * file at a time), then `ready` or `error` (and rejecting). Nothing is stored for a file that fails; the next start tries again.
 */
export async function ensureModel(files: ModelFile[], report: (s: MangaStatus) => void, store?: Store): Promise<void> {
  try {
    if (!(await Promise.all(files.map((f) => hasModel(f, store)))).every(Boolean)) {
      const total = files.reduce((n, f) => n + f.size, 0);
      let base = 0;
      for (const f of files) {
        await cachedModel(f, (done) => report({ state: "downloading", done: base + done, total }), store);
        base += f.size;
      }
    }
    report({ state: "ready" });
  } catch (e) {
    report({ state: "error", error: String(e instanceof Error ? e.message : e) });
    throw e;
  }
}
