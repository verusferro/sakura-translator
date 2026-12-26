import { expect, test } from "bun:test";
import { createPool, type PoolHost } from "../src/pool";

test("a named job goes back to the worker that had it, unless another is less busy", async () => {
  const made: { posted: { id: number }[]; answer(id: number): void }[] = [];
  const host: PoolHost = {
    worker: () => {
      const w = { posted: [] as { id: number }[], onmessage: undefined as ((e: { data: unknown }) => void) | undefined, onerror: undefined, terminate() {},
        postMessage(m: { id?: number }) { if (m.id !== undefined) w.posted.push({ id: m.id }); }, answer(id: number) { w.onmessage!({ data: { id } }); } };
      made.push(w);
      return w as unknown as Worker;
    },
    packaged: async () => new ArrayBuffer(8),
    ort: async () => ({}) as WebAssembly.Module,
  };
  const pool = createPool(host, "w.js", "m.onnx", 2, async () => ({}), 2);
  await pool.start(2, true);
  const send = async (home: string) => {
    const before = made.map((w) => w.posted.length), done = pool.run({}, [], home);
    await Bun.sleep(1);
    const at = made.findIndex((w, i) => w.posted.length > before[i]!);
    return { at, finish: async () => { made[at]!.answer(made[at]!.posted.at(-1)!.id); await done; } };
  };
  const a = await send("a"), b = await send("b");
  expect(a.at).not.toBe(b.at);
  await a.finish();
  await b.finish();
  const again = await send("b"); // both idle: its own worker, not the first free one
  expect(again.at).toBe(b.at);
  const other = await send("b"); // that worker is busy and the other is not
  expect(other.at).toBe(a.at);
  await again.finish();
  await other.finish();
  pool.stop();
});
