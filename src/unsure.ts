// The rule that leaves a free reading as drawn when the recognizer was unsure of a letter of it. Its own module: the pipeline (background page) applies it, ocr.ts (worker) measures it, and the pipeline does not load ocr.ts.
// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.
/**
 * `unsure`: a reading of at most UNSURE_LETTERS letters (the letters of its text) one of which was read under UNSURE_FLOOR (`OcrResult.doubt`: the weakest such
 * letter, for non-Japanese readings only), by a recognizer nobody re-reads (not Japanese: manga-ocr re-reads the weak Japanese readings and its own doubt decides,
 * MANGA_DOUBT). The pipeline leaves such a reading as drawn (neither sent nor erased, like scribble) when it stands free, and sends it when it stands in a bubble
 * (the translator is told a bubble is dialogue and reads it from the story). THIN.
 */
export const UNSURE_FLOOR = 0.3, UNSURE_LETTERS = 6;
/** `letters`: the letters of the reading's text; `doubt`: the weakest letter read under UNSURE_FLOOR, if any. */
export const unsure = (letters: number, doubt?: number) => doubt !== undefined && doubt < UNSURE_FLOOR && letters >= 1 && letters <= UNSURE_LETTERS;
