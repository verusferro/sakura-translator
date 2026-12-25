import { expect, test } from "bun:test";
import { inpaint } from "../src/inpaint";
import { createPool, type PoolHost } from "../src/pool";
import type { Mask } from "../src/pixels";

// ---- the windows of the eraser ----
const rect = (x: number, y: number, w: number, h: number): Mask => ({ x, y, w, h, m: new Uint8Array(w * h).fill(1) });
const page = (w: number, h: number) => new Uint8ClampedArray(w * h * 4).fill(200);

test("inpaint changes every pixel of the masks and none outside them, small masks and large ones alike", async () => {
  const w = 300, h = 300, px = page(w, h);
  const r = await inpaint(px, w, h, [rect(20, 20, 70, 70), rect(250, 250, 6, 6)], { maxSide: 512, run: async (j) => new Uint8Array(j.width * j.height * 3).fill(99) });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) expect(px[(y * w + x) * 4]).toBe((x >= 20 && x < 90 && y >= 20 && y < 90) || (x >= 250 && x < 256 && y >= 250 && y < 256) ? 99 : 200);
  expect(r.crops).toBe(2);
});

test("windows are multiples of 16, at least 192, inside the page, with 48 px of context", async () => {
  const w = 600, h = 500, sizes: [number, number][] = [];
  await inpaint(page(w, h), w, h, [rect(100, 100, 61, 70), rect(0, 400, 90, 100)], { maxSide: 512, run: async (j) => { sizes.push([j.width, j.height]); return j.rgb; } });
  for (const [cw, ch] of sizes) { expect(cw % 16).toBe(0); expect(ch % 16).toBe(0); expect(cw).toBeGreaterThanOrEqual(192); expect(cw).toBeLessThanOrEqual(w); expect(ch).toBeLessThanOrEqual(h); }
  expect(sizes.sort((a, b) => a[1] - b[1])).toEqual([[192, 192], [192, 208]]);
});

test("no window is shrunk: a long one within the cap's area runs whole at full resolution, a larger one is tiled", async () => {
  const w = 900, h = 2600;
  // windows 416×624 (longer than the cap, within its area), 416×704, 416×2000: 1, 2 and 4 runs
  for (const [mh, calls] of [[528, 1], [600, 2], [1900, 4]] as const) {
    const seen: [number, number][] = [], px = page(w, h);
    const r = await inpaint(px, w, h, [rect(100, 300, 320, mh)], { maxSide: 512, run: async (j) => { seen.push([j.width, j.height]); return new Uint8Array(j.width * j.height * 3).fill(77); } });
    expect(r.failed.size).toBe(0);
    expect(r.crops).toBe(calls);
    for (const [cw, ch] of seen) { expect(cw).toBe(320 + 96); expect(cw * ch).toBeLessThanOrEqual(512 * 512); } // the full width: nothing scaled
    if (calls === 1) expect(seen[0]![1]).toBe(mh + 96);
    for (let y = 280; y < 320 + mh; y++) for (const x of [99, 100, 260, 419, 420]) expect(px[(y * w + x) * 4]).toBe(x >= 100 && x < 420 && y >= 300 && y < 300 + mh ? 77 : 200); // every masked pixel painted, none beside
  }
});

test("a later tile sees what the earlier ones painted as picture, not as hole", async () => {
  const w = 500, h = 900, px = page(w, h), jobs: { rgb: Uint8Array; mask: Uint8Array; width: number; height: number }[] = [];
  // 320×600 at the phone's cap: tiles; the n-th fills with 10n, so a tile's picture tells which tile painted it
  const r = await inpaint(px, w, h, [rect(100, 100, 320, 600)], { maxSide: 384, run: async (j) => { jobs.push(j); return new Uint8Array(j.width * j.height * 3).fill(10 * jobs.length); } });
  expect(r.crops).toBeGreaterThan(1);
  for (const [n, j] of jobs.entries()) {
    const holes = j.mask.reduce((a, v) => a + v, 0), painted = j.rgb.filter((v, i) => i % 3 === 0 && v <= 10 * n); // the page is 200: lower values are fills
    if (!n) expect(painted.length).toBe(0);
    else expect(painted.length).toBeGreaterThan(0);
    for (let i = 0; i < j.mask.length; i++) if (j.rgb[i * 3]! <= 10 * n) expect(j.mask[i]).toBe(0); // finished: context
    expect(holes).toBeGreaterThan(0);
  }
  for (let y = 100; y < 700; y++) for (let x = 100; x < 420; x++) expect(px[(y * w + x) * 4]).not.toBe(200); // every masked pixel painted
});

test("lettering that spans a page whose width is no multiple of 16 is erased up to both edges", async () => {
  for (const w of [190, 494, 700]) { // the largest windows are 176, 480 and 688 px wide
    const h = 300, px = page(w, h);
    await inpaint(px, w, h, [rect(0, 100, w, 40)], { maxSide: 512, run: async (j) => new Uint8Array(j.width * j.height * 3).fill(77) });
    expect([0, w >> 1, w - 1].map((x) => px[(120 * w + x) * 4])).toEqual([77, 77, 77]);
  }
});

test("pool.stop while a boot is loading rejects the job waiting for it, spawns no worker, and a prewarm just gives up", async () => {
  const spawned: string[] = [], gate = Promise.withResolvers<ArrayBuffer>();
  const host: PoolHost = {
    worker: (script) => { spawned.push(script); return { postMessage() {}, terminate() { spawned.push("terminated"); } } as unknown as Worker; },
    packaged: () => gate.promise,
    ort: async () => ({}) as WebAssembly.Module,
  };
  const p = createPool(host, "w.js", "model.onnx", 1, async () => ({}), 0);
  const job = p.run({ job: 1 }, []), warm = p.start(1, true);
  const rejected = job.then(() => "ran", (e: Error) => e.message);
  p.stop(); // the caller's deadline fired while the model was still loading
  gate.resolve(new ArrayBuffer(8));
  expect(await rejected).toBe("w.js stopped while loading");
  await warm; // gives up silently
  expect(spawned).toEqual([]); // nothing was booted, nothing is running alongside another model
  // a later job boots normally
  const again = p.run({ job: 2 }, []);
  await Bun.sleep(0);
  expect(spawned).toEqual(["w.js"]);
  p.stop();
  await again.catch(() => undefined);
});

test("a worker that never answers is killed after the deadline, its job rejects, and the next job runs on a new worker", async () => {
  const made: { terminated: boolean; posted: unknown[]; onmessage?: (e: { data: unknown }) => void }[] = [];
  const host: PoolHost = {
    worker: () => { const w = { terminated: false, posted: [] as unknown[], onmessage: undefined as ((e: { data: unknown }) => void) | undefined, postMessage(m: unknown) { w.posted.push(m); }, terminate() { w.terminated = true; } }; made.push(w); return w as unknown as Worker; },
    packaged: async () => new ArrayBuffer(8),
    ort: async () => ({}) as WebAssembly.Module,
  };
  const p = createPool(host, "d.js", "m.onnx", 1, async () => ({}), 1, 0, 30);
  const hung = p.run({ job: 1 }, []).then(() => "ran", (e: Error) => e.message);
  const queued = p.run({ job: 2 }, []).then(() => "ran", (e: Error) => e.message); // behind it on the same worker
  expect(await hung).toMatch(/d\.js: no answer in 0\.03 s, worker restarted/);
  expect(await queued).toMatch(/no answer/);
  expect(made.length).toBe(1);
  expect(made[0]!.terminated).toBe(true);
  // the next job boots a replacement and is answered normally; a worker that answers within the deadline is left alone
  const next = p.run<{ id: number }>({ job: 3 }, []);
  await Bun.sleep(5);
  expect(made.length).toBe(2);
  const job = made[1]!.posted.at(-1) as { id: number };
  made[1]!.onmessage!({ data: { id: job.id } });
  expect((await next).id).toBe(job.id);
  await Bun.sleep(60);
  expect(made[1]!.terminated).toBe(false); // idle: no clock runs
});

test("a new worker's first answer gets the boot allowance on top of the deadline (it builds its sessions), later ones the deadline alone", async () => {
  const made: { terminated: boolean; posted: unknown[]; onmessage?: (e: { data: unknown }) => void }[] = [];
  const host: PoolHost = {
    worker: () => { const w = { terminated: false, posted: [] as unknown[], onmessage: undefined as ((e: { data: unknown }) => void) | undefined, postMessage(m: unknown) { w.posted.push(m); }, terminate() { w.terminated = true; } }; made.push(w); return w as unknown as Worker; },
    packaged: async () => new ArrayBuffer(8),
    ort: async () => ({}) as WebAssembly.Module,
  };
  const p = createPool(host, "b.js", "m.onnx", 1, async () => ({}), 0, 0, 30, 60);
  const first = p.run<{ id: number }>({ job: 1 }, []);
  await Bun.sleep(50); // past the 30 ms deadline, within deadline + boot
  expect(made[0]!.terminated).toBe(false);
  made[0]!.onmessage!({ data: { id: (made[0]!.posted.at(-1) as { id: number }).id } });
  await first;
  const hung = p.run({ job: 2 }, []).then(() => "ran", (e: Error) => e.message);
  expect(await hung).toMatch(/b\.js: no answer in 0\.03 s/); // the worker has answered once: the deadline alone
});

test("a worker that raises an error event fails its jobs and is dropped even without a deadline: the next job boots a new worker and is answered", async () => {
  const made: { terminated: boolean; posted: unknown[]; onmessage?: (e: { data: unknown }) => void; onerror?: (e: { message: string }) => void }[] = [];
  const host: PoolHost = {
    worker: () => { const w = { terminated: false, posted: [] as unknown[], onmessage: undefined, onerror: undefined, postMessage(m: unknown) { w.posted.push(m); }, terminate() { w.terminated = true; } }; made.push(w); return w as unknown as Worker; },
    packaged: async () => new ArrayBuffer(8),
    ort: async () => ({}) as WebAssembly.Module,
  };
  const p = createPool(host, "e.js", "m.onnx", 1, async () => ({}), 0); // deadlineMs 0: a dead slot would wait forever
  const first = p.run({ job: 1 }, []).then(() => "ran", (e: Error) => e.message);
  await Bun.sleep(5);
  made[0]!.onerror!({ message: "script error" });
  expect(await first).toBe("e.js: script error");
  expect(made[0]!.terminated).toBe(true);
  const next = p.run<{ id: number }>({ job: 2 }, []);
  await Bun.sleep(5);
  expect(made.length).toBe(2);
  const job = made[1]!.posted.at(-1) as { id: number };
  made[1]!.onmessage!({ data: { id: job.id } });
  expect((await next).id).toBe(job.id);
});

test("with idleMs the boot moves the typed arrays of `init` to the worker too (nothing is copied or kept); without it they are copied", async () => {
  const sent: { model: Uint8Array; decoder: Uint8Array }[] = [];
  // a fake worker that really transfers: structuredClone detaches what is in the transfer list, like postMessage
  const host: PoolHost = {
    worker: () => ({ postMessage(m: never, transfer: Transferable[]) { if ("model" in (m as object)) sent.push(structuredClone(m, { transfer })); }, terminate() {} }) as unknown as Worker,
    packaged: async () => new ArrayBuffer(8),
    ort: async () => ({}) as WebAssembly.Module,
  };
  for (const idleMs of [60_000, 0]) {
    const decoder = new Uint8Array([1, 2, 3, 4]);
    const p = createPool(host, "x.js", "m.onnx", 1, async () => ({ decoder, vocab: "v" }), 0, idleMs);
    void p.run({ job: 1 }, []).catch(() => undefined);
    await Bun.sleep(5);
    expect(Array.from(sent.at(-1)!.decoder)).toEqual([1, 2, 3, 4]); // the worker got the bytes either way
    expect(decoder.buffer.byteLength).toBe(idleMs ? 0 : 4); // moved (detached) or still ours
    p.stop();
  }
});

// CharSpot: a page's bubbles arrive in one burst, and its workers boot with idleMs, which moved the only copy of the model to the first of them
test("a burst of jobs boots every worker there is room for, each with the whole model, and shares the jobs out evenly", async () => {
  const made: { model: number; jobs: number }[] = [];
  const host: PoolHost = {
    worker: () => {
      const w = { model: 0, jobs: 0, terminate() {}, postMessage(m: { model?: Uint8Array }, transfer: Transferable[]) { const got = structuredClone(m, { transfer }); if (got.model) w.model = got.model.byteLength; else w.jobs++; } };
      made.push(w);
      return w as unknown as Worker;
    },
    packaged: async () => new ArrayBuffer(8),
    ort: async () => ({}) as WebAssembly.Module,
  };
  const p = createPool(host, "x.js", "m.onnx", 3, async () => ({}), 0, 60_000);
  for (let i = 0; i < 9; i++) void p.run({ job: i }, []).catch(() => undefined);
  await Bun.sleep(10);
  expect(made.map((w) => w.model)).toEqual([8, 8, 8]);
  expect(made.map((w) => w.jobs)).toEqual([3, 3, 3]);
  p.stop();
});

test("a pool whose only worker dies keeps no model bytes: the next job reads the model again", async () => {
  let loads = 0;
  const made: { onerror?: (e: { message: string }) => void }[] = [];
  const host: PoolHost = {
    worker: () => { const w: (typeof made)[number] & { postMessage(): void; terminate(): void } = { postMessage() {}, terminate() {} }; made.push(w); return w as unknown as Worker; },
    packaged: async () => { loads++; return new ArrayBuffer(8); },
    ort: async () => ({}) as WebAssembly.Module,
  };
  const p = createPool(host, "x.js", "m.onnx", 2, async () => ({}), 0, 60_000), first = p.run({}, []);
  await Bun.sleep(5);
  made[0]!.onerror!({ message: "out of memory" });
  await expect(first).rejects.toThrow("out of memory");
  void p.run({}, []).catch(() => undefined);
  await Bun.sleep(5);
  expect(loads).toBe(2); // room for a second worker had kept the bytes of the first boot
  p.stop();
});

test("a model load that never ends rejects the job after the deadline, and the next job loads the model again", async () => {
  const spawned: string[] = [];
  const host: PoolHost = {
    worker: (s) => { spawned.push(s); return { postMessage() {}, terminate() {} } as unknown as Worker; },
    packaged: () => (++loads === 1 ? new Promise<ArrayBuffer>(() => {}) : Promise.resolve(new ArrayBuffer(8))),
    ort: async () => ({}) as WebAssembly.Module,
  };
  let loads = 0;
  // a 30 ms deadline on the real clock, like the hung-worker test above: the pool takes no clock to inject
  const p = createPool(host, "s.js", "m.onnx", 1, async () => ({}), 0, 60_000, 30);
  const stalled = p.run({ job: 1 }, []).then(() => "ran", (e: Error) => e.message);
  expect(await stalled).toMatch(/s\.js: not loaded in 0\.03 s/);
  expect(spawned).toEqual([]);
  void p.run({ job: 2 }, []).catch(() => undefined);
  for (let i = 0; i < 50 && !spawned.length; i++) await Promise.resolve(); // the second load resolves at once: a few microtasks
  expect(loads).toBe(2);
  expect(spawned).toEqual(["s.js"]);
  p.stop();
});

test("a model pool (one worker, idle close, deadline) answers a hung job with a rejection, then reloads the model and boots a new worker", async () => {
  const made: { terminated: boolean; posted: unknown[]; onmessage?: (e: { data: unknown }) => void }[] = [];
  const host: PoolHost = {
    worker: () => { const w = { terminated: false, posted: [] as unknown[], onmessage: undefined as ((e: { data: unknown }) => void) | undefined, postMessage(m: unknown) { w.posted.push(m); }, terminate() { w.terminated = true; } }; made.push(w); return w as unknown as Worker; },
    packaged: async () => { loads++; return new ArrayBuffer(8); },
    ort: async () => ({}) as WebAssembly.Module,
  };
  let loads = 0;
  const p = createPool(host, "l.js", "m.onnx", 1, async () => ({}), 0, 60_000, 30);
  const hung = p.run({ job: 1 }, []).then(() => "ran", (e: Error) => e.message);
  expect(await hung).toMatch(/l\.js: no answer in 0\.03 s/);
  expect(made[0]!.terminated).toBe(true);
  const next = p.run<{ id: number }>({ job: 2 }, []);
  while ((made[1]?.posted.length ?? 0) < 2) await Promise.resolve(); // boot message, then the job
  expect(made.length).toBe(2);
  expect(loads).toBe(2); // the idle pool moved the first bytes to its worker: the replacement reads the model again
  const job = made[1]!.posted.at(-1) as { id: number };
  made[1]!.onmessage!({ data: { id: job.id } });
  expect((await next).id).toBe(job.id);
  p.stop();
});
