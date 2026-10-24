import { expect, test } from "bun:test";
import { nextReader, readerImage } from "../src/reader";
import { queue } from "../src/queue";

const doc = (links: string[], images = ["https://images.example/2.png"]) => ({
  querySelectorAll(selector: string) {
    return (selector.startsWith("img") ? images : links).map((value) => ({ getAttribute: (key: string) => key === "href" || key === "src" ? value : null }));
  },
}) as unknown as Document;

test("explicit reader links stay in the same gallery/chapter and reject ambiguous/index pages", () => {
  const page = "https://reader.example/g/678954/1/";
  expect(nextReader(doc(["../2/", "../2/#bottom"]), page)).toBe("https://reader.example/g/678954/2/");
  for (const link of ["https://other.example/g/678954/2/", "/g/678955/2/", "/g/678954/", "javascript:alert(1)", "#same"]) expect(nextReader(doc([link]), page)).toBeUndefined();
  expect(nextReader(doc(["../2/", "../3/"]), page)).toBeUndefined();
  expect(nextReader(doc(["../2/"], []), page)).toBeUndefined();
  expect(nextReader(doc(["/work/chapter-2/1"]), "https://reader.example/work/chapter-1/1")).toBeUndefined();
  expect(nextReader(doc(["?chapter=2&page=2"]), "https://reader.example/read?chapter=1&page=1")).toBeUndefined();
  expect(nextReader(doc(["/work/2"]), "https://reader.example/work/1")).toBeUndefined(); // ambiguous numeric chapters
  expect(nextReader(doc(["?chapter=1&page=2"]), "https://reader.example/read?chapter=1&page=1")).toBe("https://reader.example/read?chapter=1&page=2");
  expect(nextReader(doc(["?chapter=1&page=2&p=2"]), "https://reader.example/read?chapter=1&page=1&p=1")).toBe("https://reader.example/read?chapter=1&page=2&p=2");
  expect(readerImage(doc([], ["../page.png"]), page)).toBe("https://reader.example/g/678954/page.png");
  expect(readerImage(doc([], ["a.png", "cover.png"]), page)).toBeUndefined();
  expect(readerImage(doc([], ["data:image/png;base64,AAAA"]), page)).toBeUndefined();
});

test("queued foreground and promoted navigation win over speculative local analyses; stale work never starts", async () => {
  const run = queue(1), first = Promise.withResolvers<void>(), events: string[] = [];
  const active = run(async () => { events.push("active"); await first.promise; });
  let promoted = false;
  const ahead = run(async () => { events.push("ahead"); }, () => true);
  const stale = run(async () => { events.push("stale"); }, () => true, () => true).catch((e: Error) => e.message);
  const navigation = run(async () => { events.push("navigation"); }, () => !promoted);
  const foreground = run(async () => { events.push("visible"); });
  promoted = true;
  first.resolve();
  await Promise.all([active, ahead, navigation, foreground]);
  expect(await stale).toBe("Prefetch cancelled");
  expect(events).toEqual(["active", "navigation", "visible", "ahead"]);
});

test("local analysis overlaps earlier provider waits but provider concurrency stays bounded", async () => {
  const images = queue(4), analyses = queue(1), release = Promise.withResolvers<void>();
  let active = 0, peak = 0, local = 0, localPeak = 0;
  const reached = Promise.withResolvers<void>(), order: number[] = [];
  const jobs = Array.from({ length: 7 }, (_, i) => images(async () => {
    peak = Math.max(peak, ++active);
    await analyses(async () => { localPeak = Math.max(localPeak, ++local); order.push(i); local--; });
    if (order.length === 4) reached.resolve();
    await release.promise;
    active--;
  }, () => i !== 0));
  await reached.promise;
  expect(order).toEqual([0, 1, 2, 3]); // four analyses finish while all four providers still wait
  expect(peak).toBe(4);
  expect(localPeak).toBe(1);
  release.resolve();
  await Promise.all(jobs);
  expect(order).toHaveLength(7);
});
