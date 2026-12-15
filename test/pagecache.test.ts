import { expect, test } from "bun:test";
import { estimatePageBytes, isPageKey, pageKeys } from "../src/pagecache";

test("Clear translated pages removes page and story rows of every cache version and the stored replies, and nothing else", () => {
  const rows = ["tl46:[\"m\"]:https://a/1.jpg", "tl12:x:y", "tl:legacy", "story46:x:y", "story3:x:y", "rp:0a1b"];
  const kept = ["settings", "font", "ahead", "jocr", "erase", "lang", "chatgpt", "chatgptSignedIn", "site:example.com", "error:https://a/1", "ctx46:x:series", "ctx3:x:series", "ctx:series", "gloss:https://a/series", "tlx:y", "storyline", "xtl46:a", "patch46:a", "rpx:a"];
  expect(pageKeys([...kept.slice(0, 5), ...rows, ...kept.slice(5)])).toEqual(rows);
  expect(rows.every(isPageKey)).toBe(true);
  expect(kept.some(isPageKey)).toBe(false);
  expect(pageKeys([])).toEqual([]);
});

test("the page size estimate measures a sample per row kind and scales it; few rows are measured exactly", async () => {
  const size = (k: string) => (k.startsWith("tl") ? 100_000 + ((Number(k.split(":").at(-1)) * 7919) % 181) * 1000 : 1_000);
  const measured: string[][] = [];
  const bytesOf = async (keys: string[]) => { measured.push(keys); return keys.reduce((a, k) => a + size(k), 0); };
  const keys = [...Array.from({ length: 2000 }, (_, i) => `tl53:t:${i}`), ...Array.from({ length: 2000 }, (_, i) => `story53:t:${i}`), "settings", "gloss:x"];
  const real = keys.reduce((a, k) => a + (isPageKey(k) ? size(k) : 0), 0), est = await estimatePageBytes(keys, bytesOf);
  expect(est.exact).toBe(false);
  expect(Math.abs(est.bytes - real) / real).toBeLessThan(0.1);
  expect(measured.reduce((a, m) => a + m.length, 0)).toBeLessThanOrEqual(128); // never the whole history
  expect(await estimatePageBytes(["tl53:t:1", "story53:t:1", "settings"], bytesOf)).toEqual({ bytes: size("tl53:t:1") + 1_000, exact: true });
  expect(await estimatePageBytes(["settings"], bytesOf)).toEqual({ bytes: 0, exact: true });
});
