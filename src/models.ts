// Optional models that are not packaged in the XPI: downloaded once from a pinned URL at background start, checked against a pinned
// SHA-256 and kept in this extension's IndexedDB (survives restarts; `unlimitedStorage` lifts the quota) until a version of the extension no longer uses them (`dropOtherModels`).
/** What the options page shows of a downloaded model (erase-status.ts reports it). */
export type ModelStatus = { state: "downloading"; done: number; total: number } | { state: "ready" } | { state: "error"; error: string };
export type ModelFile = { name: string; url: string; sha256: string; size: number };
/** Where verified bytes live. Default: IndexedDB; tests pass a Map-backed one. */
export type Store = { has(key: string): Promise<boolean>; get(key: string): Promise<Uint8Array | undefined>; put(key: string, bytes: Uint8Array): Promise<void> };

const db = () => new Promise<IDBDatabase>((ok, bad) => {
  const r = indexedDB.open("models", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("files");
  r.onsuccess = () => ok(r.result);
  r.onerror = () => bad(r.error);
});
/** Blobs: the browser keeps them as files instead of cloning 100 MB into the database. */
export const idbStore: Store = {
  async has(key) {
    const d = await db();
    try { return (await new Promise<number>((ok, bad) => { const r = d.transaction("files").objectStore("files").count(key); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); })) > 0; }
    finally { d.close(); }
  },
  async get(key) {
    const d = await db();
    try {
      const v = await new Promise<unknown>((ok, bad) => { const r = d.transaction("files").objectStore("files").get(key); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
      return v instanceof Blob ? new Uint8Array(await v.arrayBuffer()) : undefined;
    } finally { d.close(); }
  },
  async put(key, bytes) {
    const d = await db();
    try {
      await new Promise<void>((ok, bad) => {
        const t = d.transaction("files", "readwrite");
        t.objectStore("files").put(new Blob([bytes as BlobPart]), key);
        t.oncomplete = () => ok();
        t.onerror = t.onabort = () => bad(t.error);
      });
    } finally { d.close(); }
  },
};

// the key carries the pinned hash: changing a pin never serves older bytes
const keyOf = (f: ModelFile) => `${f.name}@${f.sha256}`;
const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
const inflight = new Map<string, Promise<Uint8Array>>();

/** True when `f` is already stored (no download, bytes not read into memory by the caller). */
export async function hasModel(f: ModelFile, store: Store = idbStore): Promise<boolean> {
  return store.has(keyOf(f));
}

/**
 * The verified bytes of `f`: from the store, else downloaded (`onProgress(bytesDone)`), SHA-256 checked and stored. A wrong size, a
 * wrong hash or a network/HTTP failure rejects and stores nothing. Concurrent calls for one file share one download.
 */
export function cachedModel(f: ModelFile, onProgress?: (done: number) => void, store: Store = idbStore): Promise<Uint8Array> {
  const key = keyOf(f);
  let job = inflight.get(key);
  if (!job) {
    job = (async () => {
      const have = await store.get(key);
      if (have?.byteLength === f.size) return have;
      const r = await fetch(f.url);
      if (!r.ok || !r.body) throw new Error(`${f.name}: HTTP ${r.status}`);
      const bytes = new Uint8Array(f.size);
      let n = 0;
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (n + value.length > f.size) { void reader.cancel(); throw new Error(`${f.name}: larger than the expected ${f.size} bytes`); }
        bytes.set(value, n);
        n += value.length;
        onProgress?.(n);
      }
      if (n !== f.size) throw new Error(`${f.name}: ${n} bytes, expected ${f.size}`);
      const got = hex(await crypto.subtle.digest("SHA-256", bytes));
      if (got !== f.sha256) throw new Error(`${f.name}: sha256 ${got}, expected ${f.sha256}`);
      await store.put(key, bytes);
      return bytes;
    })().finally(() => inflight.delete(key));
    inflight.set(key, job);
  }
  return job;
}

/** Deletes every stored model that is not one of `keep`: an update that changes a pin or drops a model would leave the old file (up to 100 MB) on the disk for good. */
export async function dropOtherModels(keep: ModelFile[]): Promise<void> {
  const d = await db(), keys = new Set<IDBValidKey>(keep.map(keyOf)), { promise, resolve, reject } = Promise.withResolvers<void>();
  try {
    const t = d.transaction("files", "readwrite"), files = t.objectStore("files"), r = files.getAllKeys();
    r.onsuccess = () => { for (const k of r.result) if (!keys.has(k)) files.delete(k); };
    t.oncomplete = () => resolve();
    t.onerror = t.onabort = () => reject(t.error);
    await promise;
  } finally { d.close(); }
}

/** Total bytes of every downloaded model file in the store (sizes only: no file is read into memory). */
export async function storedModelBytes(): Promise<number> {
  const d = await db();
  try {
    return await new Promise<number>((ok, bad) => {
      let total = 0;
      const r = d.transaction("files").objectStore("files").openCursor();
      r.onsuccess = () => { const c = r.result; if (!c) return ok(total); if (c.value instanceof Blob) total += c.value.size; c.continue(); };
      r.onerror = () => bad(r.error);
    });
  } finally { d.close(); }
}
