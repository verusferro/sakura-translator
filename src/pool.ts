// Worker pools. Each worker has its own copy of the model and jobs go to the least busy one. Single-thread WASM each (no
// SharedArrayBuffer in Firefox extensions), so jobs run on separate cores and the page's own thread stays free. A pool
// starts `eager` workers up front and grows to `size` only while every worker is busy.
type Slot = { worker: Worker; busy: number; answered?: true; timer?: ReturnType<typeof setTimeout>; pending: Map<number, { resolve(r: never): void; reject(e: Error): void; fresh: boolean }> };
type Boot = [model: ArrayBuffer, wasm: WebAssembly.Module, init: object];
/** What a pool needs from its host (the extension's background page; a test passes fakes). */
export type PoolHost = {
  /** a module worker running `script` */
  worker(script: string): Worker;
  /** the bytes of a model file packaged in the extension */
  packaged(path: string): Promise<ArrayBuffer>;
  /** the compiled ORT wasm, shared by every worker */
  ort(): Promise<WebAssembly.Module>;
};

/**
 * `init`: what every worker is told at boot besides its model and the ORT module. `modelFile`: the model's path in the
 * extension. `idleMs`: terminate the workers after that long without a job and forget
 * the model bytes (the next job boots again); the boot message then moves the model to the pool's last worker instead of copying it.
 * `deadlineMs`: a worker that has jobs but answers none for that long is dead (a never-settling ORT run blocks every job behind it
 * on that worker): it is terminated, its pending jobs are rejected and its slot dropped, so the next job boots a replacement. A worker
 * that raises an error event is dropped the same way at once. The
 * clock restarts whenever the worker answers, so it measures the running job, not the queue behind it. A job's boot (reading the
 * model, compiling ORT) has the same deadline: when it runs out the pool stops and the job is rejected. `bootMs`: added to the deadline
 * until a new worker first answers, for a worker that builds its sessions after boot (a model that takes long to load on a phone would
 * otherwise be killed while loading, every time).
 * `stop` terminates the workers, rejects their pending jobs and invalidates every boot still loading: a job that was waiting for
 * such a boot is rejected (its caller decides whether to ask again), never restarted, and a prewarm just gives up.
 */
export function createPool(host: PoolHost, script: string, modelFile: string, size: number, init: () => Promise<object>, eager = size, idleMs = 0, deadlineMs = 0, bootMs = 0) {
  let boot: Promise<Boot> | null = null, nextId = 0, epoch = 0, idle: ReturnType<typeof setTimeout> | undefined;
  const slots: Slot[] = [], homes = new Map<string, Slot>(), HOMES = 256; // not tuned: a cache size, not a decision
  const load = () => (boot ??= Promise.all([host.packaged(modelFile), host.ort(), init()]).catch((e) => { boot = null; throw e; }));
  /** Terminates a worker, rejects its pending jobs with `why` and forgets its slot: the next job boots a replacement. */
  const drop = (slot: Slot, why: string) => {
    const at = slots.indexOf(slot);
    if (at >= 0) slots.splice(at, 1);
    clearTimeout(slot.timer);
    slot.worker.terminate();
    for (const p of slot.pending.values()) p.reject(new Error(why));
    slot.pending.clear();
    rest();
  };
  const stop = () => {
    epoch++;
    for (const s of [...slots]) drop(s, `${script} stopped`);
    boot = null;
  };
  const watch = (slot: Slot) => {
    clearTimeout(slot.timer);
    if (!deadlineMs || !slot.busy) return;
    const ms = deadlineMs + (slot.answered ? 0 : bootMs);
    slot.timer = setTimeout(() => drop(slot, `${script}: no answer in ${ms / 1000} s, worker restarted`), ms);
  };
  const rest = () => {
    clearTimeout(idle);
    if (!idleMs) return;
    if (slots.length) idle = setTimeout(() => { if (slots.every((s) => s.busy === 0)) stop(); }, idleMs);
    else boot = null; // no worker is left to close: the model bytes go now
  };
  // the boot counts against the deadline too: a model load or ORT compile that never ends must not hold its callers
  const bounded = <T>(p: Promise<T>): Promise<T> => {
    if (!deadlineMs) return p;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => { stop(); reject(new Error(`${script}: not loaded in ${deadlineMs / 1000} s`)); }, deadlineMs); });
    return Promise.race([p, late]).finally(() => clearTimeout(timer));
  };
  const spawn = ([bytes, wasm, extra]: Boot): Slot => {
    const slot: Slot = { worker: host.worker(script), busy: 0, pending: new Map() };
    slot.worker.onmessage = (e: MessageEvent<{ id: number; error?: string }>) => {
      const p = slot.pending.get(e.data.id);
      slot.pending.delete(e.data.id);
      slot.busy--;
      slot.answered = true;
      watch(slot);
      rest();
      if (!e.data.error) return p?.resolve(e.data as never);
      p?.reject(new Error(e.data.error));
      if (p?.fresh) drop(slot, `${script}: restarted after an error`);
    };
    // a worker that fails to load would leave every request waiting forever, and its slot would keep taking jobs: drop it
    slot.worker.onerror = (e) => drop(slot, `${script}: ${e.message}`);
    // the last worker there is room for takes the boot bytes (idleMs), the typed arrays in `extra` too (a second model file, say); the ones before it get copies
    const single = idleMs > 0 && slots.length + 1 >= size, copy = single ? bytes : bytes.slice(0);
    if (single) boot = null;
    const moved = single ? [copy, ...new Set(Object.values(extra).filter(ArrayBuffer.isView).map((v) => v.buffer as ArrayBuffer))] : [copy];
    try { slot.worker.postMessage({ model: new Uint8Array(copy), wasm, ...extra }, moved); }
    catch (cause) { slot.worker.terminate(); throw new Error(`${script}: cannot share ORT WebAssembly.Module`, { cause }); }
    slots.push(slot);
    return slot;
  };
  const start = async (n = eager, prewarm = false): Promise<void> => {
    if (slots.length >= Math.max(1, n)) return;
    const gen = epoch, loaded = await load();
    if (gen !== epoch) { if (prewarm) return; throw new Error(`${script} stopped while loading`); }
    try { while (slots.length < Math.max(1, n)) spawn(loaded); } finally { rest(); }
  };
  /** `home`: jobs of one name go to the worker that had the last of them, when none is less busy: it kept what its runs made of that input (ocr.ts `memo`). */
  const run = async <T>(msg: object, transfer: Transferable[], home?: string, fresh = false): Promise<T> => {
    await bounded(start());
    clearTimeout(idle);
    if (!slots.length) throw new Error(`${script} stopped`); // stopped between the boot and here
    const free = () => {
      const least = slots.reduce((a, b) => (b.busy < a.busy ? b : a)), had = home === undefined ? undefined : homes.get(home);
      return had && had.busy <= least.busy && slots.includes(had) ? had : least;
    };
    let slot = free();
    if (slot.busy > 0 && slots.length < size) {
      const gen = epoch, loaded = await bounded(load());
      if (gen !== epoch) throw new Error(`${script} stopped while loading`);
      slot = slots.length < size ? spawn(loaded) : free(); // jobs that waited here together share the workers the first of them started
    }
    slot.busy++;
    if (home !== undefined) {
      homes.delete(home);
      if (homes.size >= HOMES) homes.delete(homes.keys().next().value!);
      homes.set(home, slot);
    }
    if (slot.busy === 1) watch(slot); // a busy worker's clock already runs
    const id = nextId++, { promise, resolve, reject } = Promise.withResolvers<T>();
    slot.pending.set(id, { resolve, reject, fresh });
    slot.worker.postMessage({ id, ...msg }, transfer);
    return promise;
  };
  /**
   * `run` for a job worth a second try. A worker that answers it with an error is replaced: its WASM heap never shrinks, so after one failed allocation its next runs fail too. The jobs lost with
   * a worker (this one's error, a crash, the deadline) each run once more, on a new one. The first try copies the buffers, the second hands them over.
   */
  const insist = <T>(msg: object, transfer: Transferable[]): Promise<T> => {
    const gen = epoch;
    return run<T>(msg, [], undefined, true).catch((e: unknown) => { if (gen !== epoch) throw e; return run<T>(msg, transfer, undefined, true); }); // stopped on purpose, or never loaded: not again
  };
  return { start, run, insist, stop };
}
export type Pool = ReturnType<typeof createPool>;
