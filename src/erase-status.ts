// What the options page shows for the downloaded models: manga-ocr's (`jocr`) and the erase models' (`erase`: LaMa and the glyph net, one progress over both).
import { cachedModel, hasModel, type ModelFile, type Store } from "./models";
import type { MangaStatus } from "./manga-ocr";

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
 * Make sure every file of `files` is stored, reporting `ready` at once when they are, else `downloading` progress over all of them, then `ready` or `error` (and
 * rejecting). They are fetched side by side, so one that fails or stalls does not keep the others from being stored; the next start tries a failed one again.
 */
export async function ensureModel(files: ModelFile[], report: (s: MangaStatus) => void, store?: Store): Promise<void> {
  try {
    const stored = await Promise.all(files.map((f) => hasModel(f, store))), missing = files.filter((_, i) => !stored[i]);
    if (missing.length) {
      const total = files.reduce((n, f) => n + f.size, 0), done = files.map((f, i) => (stored[i] ? f.size : 0));
      const progress = () => report({ state: "downloading", done: done.reduce((a, b) => a + b, 0), total });
      progress();
      const jobs = await Promise.allSettled(missing.map((f) => cachedModel(f, (n) => { done[files.indexOf(f)] = n; progress(); }, store)));
      for (const j of jobs) if (j.status === "rejected") throw j.reason;
    }
    report({ state: "ready" });
  } catch (e) {
    report({ state: "error", error: String(e instanceof Error ? e.message : e) });
    throw e;
  }
}
