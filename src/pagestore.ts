// The translated pages kept on the device: one IndexedDB row per page with its units, its erase patches as PNG bytes and the page's story. The least recently read
// pages go once the rows hold more than PAGES_LIMIT. Dropping a page costs no provider call: its reply (`rp:` rows, storage.local) stays, so it is only rendered again.
import type { Side } from "./ext";
import { fromBase64, toBase64 } from "./fontfile";
import type { Context, Unit } from "./pipeline";

/** What a page adds to its series' context. */
export type PageStory = { glossary: Record<string, string>; lang?: Context["lang"] };
export type PageRow = { units: Unit[]; story: PageStory; /** `TranslateReply.open` */ open?: Side[]; /** when its reading began */ read?: number; /** when "translate again" finished with it: older readings of the page are in a wording the user turned down */ renewed?: number };
type Stored = Omit<PageRow, "units"> & { units: (Omit<Unit, "patch"> & { patch?: Uint8Array })[] };
/** What a page can be chosen by without loading it. */
type Facts = Pick<PageRow, "open" | "read" | "renewed">;
const factsOf = ({ open, read, renewed }: Facts): Facts => ({ ...(open && { open }), ...(read !== undefined && { read }), ...(renewed !== undefined && { renewed }) });
/** Kept apart from the rows, so sizes and ages are read without loading a page. `at`: when the page was last read or written. */
type Meta = Facts & { at: number; bytes: number };

/** Most bytes of pages kept, about 1,800 at the measured mean of 164 KB a page (437 MB of base64 rows for 2,000 pages). A size bound, not tuned. */
export const PAGES_LIMIT = 300e6;
const PNG = "data:image/png;base64,";

let db: Promise<IDBDatabase> | undefined;
function got<T>(r: IDBRequest<T>): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  return promise;
}
function open(): Promise<IDBDatabase> {
  if (!db) {
    const r = indexedDB.open("pages", 1);
    r.onupgradeneeded = () => { r.result.createObjectStore("rows"); r.result.createObjectStore("meta"); };
    db = got(r).catch((e) => { db = undefined; throw e; });
  }
  return db;
}
/** Runs `job` in one transaction over both stores; resolves with its value once the transaction is on disk. */
async function within<T>(mode: IDBTransactionMode, job: (rows: IDBObjectStore, meta: IDBObjectStore) => Promise<T>): Promise<T> {
  const t = (await open()).transaction(["rows", "meta"], mode);
  const ended = Promise.withResolvers<void>();
  t.oncomplete = () => ended.resolve();
  t.onabort = t.onerror = () => ended.reject(t.error);
  const [value] = await Promise.all([job(t.objectStore("rows"), t.objectStore("meta")), ended.promise]);
  return value;
}
const remove = (rows: IDBObjectStore, meta: IDBObjectStore, key: IDBValidKey) => { rows.delete(key); meta.delete(key); };

/** The last pages the database refused (a full disk, permanent private browsing): a broken store costs a page its place on the disk, never its translation. */
const unsaved = new Map<string, PageRow>();
/** Most pages in `unsaved`, a chapter's worth. A memory bound, not tuned. */
const UNSAVED = 20;
const broken = (what: string) => (e: unknown) => { console.warn(`[translator] page store: ${what} failed:`, e); return undefined; };

/** The page stored under `key`, which becomes the most recently read. A store that can't be read holds no page. */
export async function getPage(key: string): Promise<PageRow | undefined> {
  const kept = unsaved.get(key);
  if (kept) return structuredClone(kept);
  const row = await within("readwrite", async (rows, meta) => {
    const [row, m] = await Promise.all([got<Stored | undefined>(rows.get(key)), got<Meta | undefined>(meta.get(key))]);
    if (m) meta.put({ ...m, at: Date.now() } satisfies Meta, key);
    return row;
  }).catch(broken("reading"));
  return row && decode(row);
}

const decode = (row: Stored): PageRow => ({ ...row, units: row.units.map(({ patch, ...u }) => (patch ? { ...u, patch: PNG + toBase64(patch) } : u)) });
/** Every page held, without its units. */
export async function pagesHeld(): Promise<({ key: string } & Facts)[]> {
  const [keys, metas] = (await within("readonly", (_, meta) => Promise.all([got(meta.getAllKeys()), got<Meta[]>(meta.getAll())])).catch(broken("reading"))) ?? [[], []];
  return [...[...unsaved].map(([key, row]) => ({ key, ...factsOf(row) })), ...keys.map((key, i) => ({ key: String(key), ...factsOf(metas[i]!) }))];
}

/** Stores a page, then drops the least recently read others until at most `limit` bytes are held. */
export async function putPage(key: string, page: PageRow, limit = PAGES_LIMIT): Promise<void> {
  const { units, story } = page, facts = factsOf(page), row: Stored = { story, ...facts, units: units.map(({ patch, ...u }) => (patch ? { ...u, patch: fromBase64(patch.slice(PNG.length)) } : u)) };
  // the patches' bytes and the rest as JSON: what the page holds, not the database's own overhead
  const bytes = row.units.reduce((n, u) => n + (u.patch?.byteLength ?? 0), new TextEncoder().encode(JSON.stringify([key, story, units.map(({ patch: _, ...u }) => u)])).length);
  unsaved.delete(key);
  await within("readwrite", async (rows, meta) => {
    rows.put(row, key);
    meta.put({ at: Date.now(), bytes, ...facts } satisfies Meta, key);
    const [keys, metas] = await Promise.all([got(meta.getAllKeys()), got<Meta[]>(meta.getAll())]);
    let total = metas.reduce((n, m) => n + m.bytes, 0);
    for (const [k, m] of keys.map((k, i) => [k, metas[i]!] as const).sort((a, b) => a[1].at - b[1].at)) {
      if (total <= limit) break;
      if (k === key) continue;
      remove(rows, meta, k);
      total -= m.bytes;
    }
  }).catch((e) => {
    broken("writing")(e);
    unsaved.set(key, structuredClone({ units, story, ...facts }));
    if (unsaved.size > UNSAVED) unsaved.delete(unsaved.keys().next().value!);
  });
}

/** Drops the pages whose key `stale` picks. */
export function dropPages(stale: (key: string) => boolean): Promise<void> {
  for (const key of [...unsaved.keys()]) if (stale(key)) unsaved.delete(key);
  return within("readwrite", async (rows, meta) => {
    for (const key of await got(meta.getAllKeys())) if (stale(String(key))) remove(rows, meta, key);
  });
}

export const pageStats = (): Promise<{ pages: number; bytes: number }> => within("readonly", async (_rows, meta) => {
  const all = await got<Meta[]>(meta.getAll());
  return { pages: all.length, bytes: all.reduce((n, m) => n + m.bytes, 0) };
});
