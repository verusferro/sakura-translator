import { expect, test } from "bun:test";
import { kanjiTwins } from "../src/ocr";

// Ink sizes (width, height) in a 23 px wide column. The recognizer reads the kanji 力 as カ before katakana (全力フェラ → 全カフェラ);
// kana are drawn smaller than kanji, so a カ as large as the kanji beside it is 力, a kana-sized one stays カ.
test("a カ drawn as large as the kanji before it is the kanji 力", () => {
  const kanji: [number, number] = [22, 22];
  expect(kanjiTwins(["全", "カ", "フ"], [kanji, [21, 22], [17, 18]], 23)).toEqual(["全", "力", "フ"]);
  expect(kanjiTwins(["全", "カ", "フ"], [kanji, [18, 19], [17, 18]], 23)).toEqual(["全", "カ", "フ"]); // kana-sized
  expect(kanjiTwins(["謎", "の", "カ"], [kanji, [20, 20], [21, 22]], 23)).toEqual(["謎", "の", "カ"]); // no kanji right before it
  expect(kanjiTwins(["小", "カ"], [[12, 22], [21, 22]], 23)).toEqual(["小", "カ"]); // the only kanji is narrow: no em to compare with
});
