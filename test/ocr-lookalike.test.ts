import { expect, test } from "bun:test";
import { doubtedKanji, kanaSized, kanaWins, kanjiTwins, type Stat } from "../src/ocr";

// Ink sizes (width, height) in a 23 px wide column. The recognizer reads the kanji 力 as カ before katakana (全力フェラ → 全カフェラ);
// kana are drawn smaller than kanji, so a カ as large as the kanji beside it is 力, a kana-sized one stays カ.
test("a カ drawn as large as the kanji before it is the kanji 力", () => {
  const kanji: [number, number] = [22, 22];
  expect(kanjiTwins(["全", "カ", "フ"], [kanji, [21, 22], [17, 18]], 23)).toEqual(["全", "力", "フ"]);
  expect(kanjiTwins(["全", "カ", "フ"], [kanji, [18, 19], [17, 18]], 23)).toEqual(["全", "カ", "フ"]); // kana-sized
  expect(kanjiTwins(["謎", "の", "カ"], [kanji, [20, 20], [21, 22]], 23)).toEqual(["謎", "の", "カ"]); // no kanji right before it
  expect(kanjiTwins(["小", "カ"], [[12, 22], [21, 22]], 23)).toEqual(["小", "カ"]); // the only kanji is narrow: no em to compare with
});

// Hand-lettered kana share strokes with kanji: ハ read 八 (Chainsaw Man p29: ハラ空かして read 八ラ空かして; ja-689426 p21 ハメ read 八メ), ん 九, ぶ 烈. A cell read as one kanji is asked again with only kana allowed when the
// recognizer is unsure of it, or when it is kana-sized; a kanji beside a kanji read surely (a word of kanji: 魔力) is never asked, and a sure kanji gives way only to a kana reading clearly surer than its own.
test("a kanji the recognizer is unsure of or of a kana's size is asked again as a kana, a sure large one or one in a word of kanji is not", () => {
  const st = (min: number): Stat => ({ sum: min, n: 1, min });
  const none = () => false, big = () => false, tiny = () => true;
  expect(doubtedKanji(["八", "ラ", "空", "か", "し", "て"], [st(0.71), st(0.99), st(1), st(0.98), st(0.99), st(1)], none, big)).toEqual([0]);
  expect(doubtedKanji(["九", ""], [st(0.52), { sum: 0, n: 0 }], none, big)).toEqual([0]);
  expect(doubtedKanji(["魔", "力", "が"], [st(1), st(0.7), st(1)], none, big)).toEqual([]); // beside a sure kanji
  expect(doubtedKanji(["ち", "烈", "前"], [st(0.61), st(0.46), st(0.44)], none, big)).toEqual([1, 2]); // two unsure kanji do not vouch for each other
  expect(doubtedKanji(["空", "か"], [st(1), st(0.98)], none, big)).toEqual([]); // read surely and large: stays
  expect(doubtedKanji(["八", "メ", "て"], [st(0.82), st(0.82), st(0.99)], none, (i) => i === 0)).toEqual([0]); // sure but kana-sized: asked
  expect(doubtedKanji(["八", "ラ"], [st(0.71), st(0.99)], (i) => i === 0, tiny)).toEqual([]); // a cell that reads as a shape
  expect(doubtedKanji(["ハ", "ラ"], [st(0.71), st(0.99)], none, tiny)).toEqual([]); // already kana
  expect(kanaWins(st(0.946), st(0.817))).toBe(true); // 八→ハ of ja-689426 p21: a sure kanji, the kana 0.13 surer
  expect(kanaWins(st(0.98), st(0.95))).toBe(false); // 口 for ロ at 0.95: stays
  expect(kanaWins(st(0.984), st(0.71))).toBe(true); // an unsure kanji needs only a sure kana
  expect(kanaWins(st(0.7), st(0.5))).toBe(false); // the kana is itself unsure
});

test("a cell is kana-sized when its ink is at most 1.2 times the median ink of the column's cells read as other than kanji", () => {
  expect(kanaSized([70, 75, 90, 131], ["八", "メ", "て", "だ"], 0)).toBe(true);
  expect(kanaSized([252, 75, 90, 131], ["死", "ぬ", "か", "も"], 0)).toBe(false);
  expect(kanaSized([70, 75], ["八", "メ"], 0)).toBe(false); // one kana is no reference
});
