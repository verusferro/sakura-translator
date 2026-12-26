import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createOcr } from "../src/ocr";
import { exclusive } from "../src/ort-wasm";

// A file of its own: `external` is measured, and the garbage of other tests' models, collected meanwhile, hides what the queue holds.
const models = "models/ocr/";

test.skipIf(!existsSync(`${models}spotter.onnx`))("Korean crops waiting for their turn hold no input of the net", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  await ocr.warm("korean");
  const crops = Array.from({ length: 12 }, (_, i) => {
    const d = new Uint8ClampedArray(64 * 32 * 4).fill(255); // each its own crop: one reading is not shared
    d.fill(0, i * 4, i * 4 + 3);
    return { d, w: 64, h: 32 };
  });
  const gate = Promise.withResolvers<void>(), held = exclusive(() => gate.promise);
  Bun.gc(true);
  const before = process.memoryUsage().external, reads = crops.map((c) => ocr(c, "korean"));
  await Bun.sleep(200);
  const grew = process.memoryUsage().external - before;
  gate.resolve();
  await Promise.all([held, ...reads]);
  expect(grew).toBeLessThan(8e6); // 12 inputs are 21 MB
}, 60_000);
