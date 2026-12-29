import "fake-indexeddb/auto";
import { beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { dropPages, getPage, pagesHeld, pageStats, putPage, type PageRow } from "../src/pagestore";

const png = (n: number) => `data:image/png;base64,${btoa("x".repeat(n))}`;
const page = (en: string, bytes = 900): PageRow => ({ units: [{ en, patch: png(bytes) }, { en: "no erase" }] as PageRow["units"], story: { glossary: { 田: "Ta" }, lang: "japanese" } });
const held = async (...keys: string[]) => { const out: string[] = []; for (const k of keys) if (await getPage(k)) out.push(k); return out; };
let clock = 1_000_000;
const later = () => setSystemTime(new Date(clock += 1000));
beforeEach(() => dropPages(() => true));

test("a stored page comes back as it was, patches included; an unknown one is undefined", async () => {
  await putPage("tl1:a", page("Hello"));
  expect(await getPage("tl1:a")).toEqual(page("Hello"));
  await putPage("tl1:open", { ...page("Hello"), open: ["below"] });
  expect((await getPage("tl1:open"))!.open).toEqual(["below"]);
  expect(await getPage("tl1:b")).toBeUndefined();
});

test("what a page is chosen by is told without loading it", async () => {
  await putPage("tl1:a", { ...page("Hello"), open: ["below"], read: 5, renewed: 9 });
  await putPage("tl1:b", page("Plain"));
  await getPage("tl1:a"); // read since
  expect(await pagesHeld()).toEqual([{ key: "tl1:a", open: ["below"], read: 5, renewed: 9 }, { key: "tl1:b" }]);
});

test("over the limit the least recently read page goes, never the one just written", async () => {
  for (const k of ["a", "b", "c"]) { later(); await putPage(k, page(k), 3500); }
  later(); await getPage("a"); // read again: b is now the oldest
  later(); await putPage("d", page("d"), 3500);
  expect(await held("a", "b", "c", "d")).toEqual(["a", "c", "d"]);
  await putPage("huge", page("huge", 9000), 3500);
  expect(await held("a", "c", "d", "huge")).toEqual(["huge"]);
});

test("a database that refuses costs a page its place on the disk, not its translation", async () => {
  await putPage("disk", page("disk"));
  const refuse = spyOn(IDBDatabase.prototype, "transaction").mockImplementation(() => { throw new DOMException("no", "InvalidStateError"); }), warn = spyOn(console, "warn").mockImplementation(() => {});
  expect(await getPage("disk")).toBeUndefined(); // a miss, not an error
  for (let i = 0; i <= 20; i++) await putPage(`m${i}`, page(`m${i}`));
  expect(await getPage("m20")).toEqual(page("m20"));
  expect(await getPage("m0")).toBeUndefined(); // only the last 20 are held
  await dropPages(() => true).catch(() => undefined);
  expect(await getPage("m20")).toBeUndefined();
  refuse.mockRestore(); warn.mockRestore();
  expect(await getPage("disk")).toEqual(page("disk"));
});

test("writing a page again replaces its size; dropping pages takes them out of the totals", async () => {
  await putPage("tl1:a", page("a", 5000));
  await putPage("tl1:a", page("a", 900));
  await putPage("tl2:b", page("b", 900));
  const { pages, bytes } = await pageStats();
  expect(pages).toBe(2);
  expect(bytes).toBeGreaterThan(1800);
  expect(bytes).toBeLessThan(2200);
  await dropPages((k) => k.startsWith("tl1:"));
  expect((await pageStats()).pages).toBe(1);
  expect(await getPage("tl1:a")).toBeUndefined();
});
