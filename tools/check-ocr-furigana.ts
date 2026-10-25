// Explicit model-backed check: bun tools/check-ocr-furigana.ts <RGBA file> <width> <height> <expected text>
// Kept outside the default model-free test suite. Uses local models/ocr, never a provider.
import { strict as assert } from "node:assert";
import { createOcr } from "../src/ocr";
const [file, width, height, expected] = process.argv.slice(2);
assert(file && width && height && expected, "Provide an RGBA crop, dimensions and expected OCR text");
const w = Number(width), h = Number(height), d = new Uint8Array(await Bun.file(file).arrayBuffer());
assert(w > 0 && h > 0 && d.length === w * h * 4, "RGBA dimensions must match");
const ocr = createOcr(new URL("../models/ocr/", import.meta.url).href);
assert.equal((await ocr({ d, w, h }, "japanese")).text, expected);
const times: number[] = [];
for (let i = 0; i < 5; i++) {
  const start = performance.now();
  assert.equal((await ocr({ d, w, h }, "japanese")).text, expected);
  times.push(performance.now() - start);
}
console.log(JSON.stringify({ text: expected, warmMs: times, medianMs: times.toSorted((a, b) => a - b)[2] }));
