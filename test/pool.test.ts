import { expect, test } from "bun:test";
import { createPool, type PoolHost } from "../src/pool";

test("a worker that fails an insisted job is replaced, and the jobs lost with it run once more on the new one", async () => {
  const made: { ids: number[]; ended: boolean; answer(id: number, error?: string): void; crash(): void }[] = [];
  const host: PoolHost = {
    worker: () => {
      const w = { ids: [] as number[], ended: false, onmessage: undefined as ((e: { data: unknown }) => void) | undefined, onerror: undefined as ((e: { message: string }) => void) | undefined, terminate() { w.ended = true; },
        postMessage(m: { id?: number }) { if (m.id !== undefined) w.ids.push(m.id); }, answer(id: number, error?: string) { w.onmessage!({ data: { id, error } }); }, crash() { w.onerror!({ message: "gone" }); } };
      made.push(w);
      return w as unknown as Worker;
    },
    packaged: async () => new ArrayBuffer(8),
    ort: async () => ({}) as WebAssembly.Module,
  };
  const pool = createPool(host, "w.js", "m.onnx", 1, async () => ({}), 0, 60_000), posted = async (at: number, n: number) => { while ((made[at]?.ids.length ?? 0) < n) await Bun.sleep(1); };
  const a = pool.insist<{ id: number }>({}, []), b = pool.insist<{ id: number }>({}, []);
  await posted(0, 2);
  made[0]!.answer(made[0]!.ids[0]!, "out of memory");
  expect(made[0]!.ended).toBe(true);
  await posted(1, 2); // both, not only the one that failed
  for (const id of made[1]!.ids) made[1]!.answer(id);
  await Promise.all([a, b]);

  const c = pool.insist({}, []).catch((e: Error) => e.message);
  await posted(1, 3);
  made[1]!.crash();
  await posted(2, 1);
  made[2]!.answer(made[2]!.ids[0]!, "still no memory"); // a second failure is the job's answer
  expect(await c).toBe("still no memory");
  expect(made).toHaveLength(3);

  const d = pool.insist({}, []).catch((e: Error) => e.message);
  await posted(3, 1);
  pool.stop();
  expect(await d).toBe("w.js stopped"); // on purpose: no new worker
  expect(made).toHaveLength(4);
});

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
