import { expect, spyOn, test } from "bun:test";
import * as ort from "onnxruntime-web/wasm";
import { createCharspot } from "../src/charspot-worker";

/** A net that reads, whatever it is shown, characters too small to be read well: three one under the other (`down`) or side by side, and one in the far corner. */
async function fakeReader(down: boolean, onRun: (width: number, height: number) => void) {
  const session = { run: async ({ img }: { img: { dims: number[] } }) => {
    onRun(img.dims[3]!, img.dims[2]!);
    await Bun.sleep(1);
    const at = [0, 10, 20].flatMap((a) => (down ? [0, a, 8, a + 8] : [a, 0, a + 8, 8]));
    return {
      boxes: { data: Float32Array.from([...at, img.dims[3]! - 8, img.dims[2]! - 8, img.dims[3]!, img.dims[2]!]) },
      scores: { data: Float32Array.from([0.6, 0.6, 0.6, 0.6]) }, // under SURE_MEAN: no furigana is looked for
      ids: { data: BigInt64Array.from([0n, 0n, 0n, 0n]) }, order: { data: BigInt64Array.from([0n, 1n, 2n, 3n]) },
    };
  } };
  const create = spyOn(ort.InferenceSession, "create").mockResolvedValue(session as unknown as ort.InferenceSession);
  try { return await createCharspot(new Uint8Array(), JSON.stringify({ characters: ["字"] })); } finally { create.mockRestore(); }
}
/** White paper with ink (a checker, so that no line through it is plain) where `ink` says. */
function page(width: number, height: number, ink: (x: number, y: number) => boolean) {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if ((x + y) % 2 === 0 && ink(x, y)) data.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);
  return { data, width, height };
}
// twelve lines of text with a 4 px leading (and, turned, the same as columns)
const lines = () => page(400, 240, (_, y) => y % 20 < 16);
const columns = () => page(240, 400, (x) => x % 20 < 16);
async function runs(img: { data: Uint8ClampedArray; width: number; height: number }, down: boolean) {
  const seen: number[] = [];
  const read = await fakeReader(down, (w, h) => seen.push(w / h));
  return { seen, chars: (await read(img)).chars };
}

test("a small-lettered block is cut between its lines where the reading and the pixels agree on their way, else read whole", async () => {
  for (const [img, down] of [[lines, false], [columns, true]] as const) {
    const { seen, chars } = await runs(img(), down);
    expect(seen.length).toBeGreaterThan(1);
    // cutting between lines makes every piece longer along its lines than the whole; a cut through them shorter
    for (const ratio of seen.slice(1)) if (down) expect(ratio).toBeLessThan(seen[0]!); else expect(ratio).toBeGreaterThan(seen[0]!);
    // rows are read top first, columns right first
    const at = chars.filter((_, i) => i % 4 === 0).map((c) => (down ? -c.x1 : c.y1));
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect((await runs(img(), !down)).seen.length).toBe(1);
  }
});

// two columns have one gutter, the gaps between their letters run in line: the rows they make must not win
test("two columns of letters are never cut across", async () => {
  const two = page(38, 400, (x, y) => (x < 16 || x >= 22) && y % 20 < 16);
  for (const down of [true, false]) expect((await runs(two, down)).seen.length).toBe(1);
});

test("a crop's pieces are cut at most three deep, and a second crop starts only when the first is answered", async () => {
  const events: string[] = [];
  const read = await fakeReader(false, (w, h) => events.push(w > h ? "rows" : "columns"));
  const many = () => page(400, 800, (_, y) => y % 10 < 6);
  await Promise.all([read(many()).then(() => events.push("first answered")), read(many()).then(() => events.push("second answered"))]);
  const first = events.indexOf("first answered");
  expect(first).toBe(15); // 1 + 2 + 4 + 8 runs
  expect(events.length).toBe(32);
});
