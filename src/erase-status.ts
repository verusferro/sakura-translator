// What the options page shows under "Better erase over art": the LaMa download (like Better Japanese OCR's) and, as a second line,
// the text-mask model that is only fetched when the first see-through caption needs it.
import { cachedModel, hasModel, type ModelFile, type Store } from "./models";
import type { MangaStatus } from "./manga-ocr";

/** Stored under `erase`: LaMa's state, and `text` for the text-mask model (absent: not needed yet). */
export type EraseStatus = MangaStatus & { text?: MangaStatus };

/**
 * `write` receives the whole status after every change; download progress is passed on at most 4 times a second (`now`: the clock).
 * ponytail: the state lives in the background page only; a restart rebuilds it from what is stored (`ready` lines).
 */
export function createEraseStatus(write: (s: EraseStatus) => void, now: () => number = Date.now) {
  let lama: MangaStatus | undefined, text: MangaStatus | undefined, shown = 0;
  const publish = (progress: boolean) => {
    if (progress && now() - shown < 250) return;
    shown = now();
    if (lama || text) write({ ...(lama ?? { state: "ready" as const }), ...(text ? { text } : {}) });
  };
  return {
    lama(s: MangaStatus) { lama = s; publish(s.state === "downloading"); },
    text(s: MangaStatus) { text = s; publish(s.state === "downloading"); },
    /** the switch went off: forget everything */
    clear() { lama = text = undefined; },
  };
}

/** Make sure `f` is stored, reporting `ready` at once when it is, else `downloading` progress, then `ready` or `error` (and rejecting). */
export async function ensureModel(f: ModelFile, report: (s: MangaStatus) => void, store?: Store): Promise<void> {
  if (await hasModel(f, store)) { report({ state: "ready" }); return; }
  try {
    await cachedModel(f, (done) => report({ state: "downloading", done, total: f.size }), store);
    report({ state: "ready" });
  } catch (e) {
    report({ state: "error", error: String(e instanceof Error ? e.message : e) });
    throw e;
  }
}
