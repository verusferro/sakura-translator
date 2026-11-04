// Display lettering the detector finds only in weak pieces (a magazine's vertical title: weakColumns, growColumn, and the furigana the detector does find beside it). Synthetic pages only.
import { expect, test } from "bun:test";
import { analyzeImage, weakColumns, type Env, type Img } from "../src/pipeline";
import { growColumn, type Box } from "../src/pixels";
import { DEFAULTS } from "../src/settings";

const W = 720;
const blank = (width: number, height: number): Img => ({ data: new Uint8ClampedArray(width * height * 4).fill(255), width, height });
const rect = (img: Img, x1: number, y1: number, x2: number, y2: number, c: [number, number, number]) => {
  for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) { const i = (y * img.width + x) * 4; img.data[i] = c[0]; img.data[i + 1] = c[1]; img.data[i + 2] = c[2]; }
};
const RED: [number, number, number] = [225, 4, 15];
const box = (x1: number, y1: number, x2: number, y2: number): Box => ({ x1, y1, x2, y2 });
const det = (b: Box, score: number, cls = 2) => ({ box: b, cls, score });

/** A red column 80 wide from y 100 to `end` made of glyphs 120 tall with 20 px between them. */
const title = (end = 1500) => {
  const img = blank(W, 1800);
  for (let y = 100; y + 120 <= end; y += 140) rect(img, 10, y, 90, y + 120, RED);
  return img;
};
const pieces = (n: number, score = 0.2, x = [10, 90]) => Array.from({ length: n }, (_, i) => det(box(x[0]!, 100 + i * 280, x[1]!, 100 + i * 280 + 260), score));

// weakColumns: WEAK_FLOOR, WEAK_VOTES, WEAK_WIDE, the tall test
test("three weak text boxes stacked in one column are one title box, grown over the ink they stop short of", () => {
  const [c] = weakColumns(title(), pieces(3), []);
  expect(c!.box).toEqual(box(10, 100, 90, 1480)); // the votes end at y 920; the red ink goes on to 1480
  expect(weakColumns(title(), pieces(2), [])).toEqual([]);
});
test("a weak box scores at least 0.15 to vote, and a box the detector kept is no weak vote", () => {
  expect(weakColumns(title(), pieces(3, 0.16), [])).toHaveLength(1);
  expect(weakColumns(title(), pieces(3, 0.14), [])).toEqual([]);
  expect(weakColumns(title(), pieces(3, 0.41), [])).toEqual([]); // above the text floor it is an ordinary box
  expect(weakColumns(title(), pieces(3), pieces(3).map((d) => ({ ...d, score: 0.9 })))).toEqual([]);
});
test("a weak column is a title only when it is at least 8% of the page wide and taller than 1.6 widths", () => {
  expect(weakColumns(title(), pieces(3, 0.2, [10, 70]), [])).toHaveLength(1); // 60 of 720: 8.3%
  expect(weakColumns(title(), pieces(3, 0.2, [10, 66]), [])).toEqual([]); // 56: 7.8%
  const row = [0, 1, 2].map((i) => det(box(10 + i * 230, 100, 10 + i * 230 + 220, 160), 0.2)); // a row of boxes, not a column
  expect(weakColumns(title(), row, [])).toEqual([]);
});
test("weak boxes of other x extents or a page apart are not one column", () => {
  const apart = [det(box(10, 100, 90, 360), 0.2), det(box(10, 380, 90, 640), 0.2), det(box(300, 660, 380, 920), 0.2)];
  expect(weakColumns(title(), apart, [])).toEqual([]);
  const far = [det(box(10, 100, 90, 360), 0.2), det(box(10, 380, 90, 640), 0.2), det(box(10, 740, 90, 1000), 0.2)]; // 100 px gap: more than the 80 px width
  expect(weakColumns(title(), far, [])).toEqual([]);
});

test("a recovered column that holds two kept text boxes wider than furigana is no title: the detector found that text whole", () => {
  const line = (y: number) => det(box(10, y, 90, y + 40), 0.8); // kept lines as wide as the column (a profile's text lines between weak pieces of the art around it)
  expect(weakColumns(title(), pieces(3), [line(300)])).toHaveLength(1); // one text box of its own does not stop a title
  expect(weakColumns(title(), pieces(3), [line(300), line(400)])).toEqual([]);
  const ruby = (y: number) => det(box(10, y, 40, y + 40), 0.8); // 30 of 80 px: furigana
  expect(weakColumns(title(), pieces(3), [ruby(300), ruby(400), ruby(500)])).toHaveLength(1);
});

// growColumn: COLUMN.gap, COLUMN.border, COLUMN.ink
test("a column's pen colour carries on across gaps under one column width and stops at a wider one", () => {
  const run = (gap: number) => {
    const img = blank(W, 900);
    rect(img, 10, 100, 90, 300, RED); rect(img, 10, 300 + gap, 90, 300 + gap + 100, RED);
    return growColumn(img.data, W, 900, box(10, 100, 90, 300));
  };
  expect(run(78).y2).toBe(478); // 78 px: the second block is part of the title
  expect(run(82).y2).toBe(300); // 82 px: a separate thing
});
test("a column never grows past three times its own length, nor does a speck of under three pixels carry it on", () => {
  const img = blank(W, 1800);
  rect(img, 10, 100, 90, 1700, RED); // pen-coloured art all the way down
  expect(growColumn(img.data, W, 1800, box(10, 100, 90, 300)).y2).toBe(500); // 200 long: at most 600 in all
  const two = blank(W, 900);
  rect(two, 10, 100, 90, 300, RED); rect(two, 10, 320, 12, 330, RED);
  expect(growColumn(two.data, W, 900, box(10, 100, 90, 300)).y2).toBe(300);
});

test("near copies of one weak box are one vote: the detector's many queries for one region are not a long line", () => {
  const copies = [0, 1, 2, 3].map((i) => det(box(10, 100 + i * 10, 90, 600 + i * 10), 0.2 - i * 0.01)); // four boxes of one region, each 98% inside the next
  expect(weakColumns(title(), copies, [])).toEqual([]);
  expect(weakColumns(title(), [...copies, det(box(10, 640, 90, 900), 0.2)], [])).toEqual([]); // the copies and one more piece: two votes
  expect(weakColumns(title(), [...copies, det(box(10, 640, 90, 900), 0.2), det(box(10, 920, 90, 1180), 0.2)], [])).toHaveLength(1); // three
});

// in the pipeline: the column is one region and the furigana the detector found beside it is dropped, unless it is as wide as the column
const detecting = (boxes: { b: Box; score: number }[]): Env => {
  let tile = 0; // the page is three tiles tall: the boxes are the first tile's
  return {
  settings: DEFAULTS, log() {}, patch: async () => "AA==",
  detect: async () => (tile++ ? { labels: [], boxes: [], scores: [] } : { labels: boxes.map(() => 2), boxes: boxes.flatMap(({ b }) => [b.x1, b.y1, b.x2, b.y2]), scores: boxes.map(({ score }) => score) }) as never,
  ocr: async (_img, l) => ({ text: l === "auto" ? "japanese\n少年は" : "少年は", ruby: [] }),
  };
};
test("the furigana the detector found beside a recovered title is dropped, a text box as wide as the column is kept", async () => {
  const img = title(920), column = pieces(3).map((d) => ({ b: d.box, score: d.score })); // a column that fills under half the page: one that filled more, 10 times as tall as wide, would be a margin strip (detection.test.ts)
  const ruby = { b: box(60, 300, 90, 360), score: 0.47 }; // 30 of the column's 80: 0.38
  const regions = async (extra: { b: Box; score: number }[]) => (await analyzeImage(detecting([...column, ...extra]), img)).regions.map((r) => r.box);
  expect(await regions([ruby])).toEqual([box(10, 100, 90, 920)]);
  expect((await regions([{ b: box(10, 300, 90, 360), score: 0.47 }])).length).toBe(2); // as wide as the column: text of its own
});
