import { expect, test } from "bun:test";
import { isPageKey, pageKeys } from "../src/pagecache";

test("Clear translated pages removes page and story rows of every cache version and the stored replies, and nothing else", () => {
  const rows = ["tl46:[\"m\"]:https://a/1.jpg", "tl12:x:y", "tl:legacy", "story46:x:y", "story3:x:y", "rp:0a1b"];
  const kept = ["settings", "font", "ahead", "jocr", "erase", "lang", "site:example.com", "error:https://a/1", "ctx46:x:series", "ctx3:x:series", "ctx:series", "gloss:https://a/series", "tlx:y", "storyline", "xtl46:a", "patch46:a", "rpx:a"];
  expect(pageKeys([...kept.slice(0, 5), ...rows, ...kept.slice(5)])).toEqual(rows);
  expect(rows.every(isPageKey)).toBe(true);
  expect(kept.some(isPageKey)).toBe(false);
  expect(pageKeys([])).toEqual([]);
});
