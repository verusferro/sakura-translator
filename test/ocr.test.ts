import { expect, test } from "bun:test";
import { barGlyph, faint, pickLang, scribble, stray, type Reading } from "../src/ocr";
import { cjkLine } from "../src/resample";
import { series } from "../src/series";

test("confidence probe distinguishes CJK from Hangul garbage and Latin", () => {
  const probe = (korean: Reading, cjk: Reading, latin: Reading) => pickLang({ korean, cjk, latin });
  expect(probe({ text: "거기다 강의 녹취록은", score: 26.7 }, { text: "漢文字", score: 2 }, { text: "OLF", score: 5.5 })).toBe("korean");
  expect(probe({ text: "한", score: 0.8 }, { text: "好热……", score: 3 }, { text: "", score: 0 })).toBe("chinese");
  expect(probe({ text: "", score: 0 }, { text: "あれなんか", score: 5 }, { text: "", score: 0 })).toBe("japanese");
  expect(probe({ text: "OPPA LEVANTATE", score: 46.4 }, { text: "OPPA LEVANTATE", score: 42.2 }, { text: "¡OPPA, LEVÁNTATE!", score: 47.1 })).toBe("latin");
  expect(probe({ text: "", score: 0 }, { text: "?", score: 0.6 }, { text: "", score: 0 })).toBe("");
  expect(probe({ text: "", score: 0 }, { text: "あ", score: 0.98 }, { text: "", score: 0.1 })).toBe("japanese");
  expect(probe({ text: "네", score: 0.98 }, { text: "", score: 0.1 }, { text: "", score: 0.1 })).toBe("korean");
  expect(probe({ text: "", score: 0.1 }, { text: "好♥", score: 0.98 }, { text: "", score: 0.1 })).toBe("chinese");
  expect(probe({ text: "", score: 0 }, { text: "元", score: 0.73 }, { text: "", score: 0 })).toBe(""); // a sure-looking single glyph at 0.73: the weakest-glyph cut
  expect(probe({ text: "", score: 0 }, { text: "咕", score: 0.94 }, { text: "", score: 0 })).toBe("chinese"); // the nearest pass of the sweep
  expect(probe({ text: "한", score: 0.7 }, { text: "あ", score: 0.98 }, { text: "", score: 0 })).toBe("");
  expect(probe({ text: "", score: 0 }, { text: "あ♥", score: 1.2, min: 0.3 }, { text: "", score: 0 })).toBe("");
  expect(probe({ text: "", score: 0 }, { text: "", score: 0 }, { text: "V", score: 0.99 })).toBe("");
});

test("scribble: four or more recognized letters and none read above 0.6; fewer letters, or one sure letter, is lettering", () => {
  expect(scribble({ letters: 6, peak: 0.47 })).toBe(true); // a drawn sound effect read as "像地「ができ。"
  expect(scribble({ letters: 4, peak: 0.59 })).toBe(true);
  expect(scribble({ letters: 3, peak: 0.2 })).toBe(false); // a bold two- or three-kana gasp reads as unsurely
  expect(scribble({ letters: 8, peak: 0.6 })).toBe(false);
  expect(scribble({})).toBe(false); // hearts only
});

test("faint: one letter or more and none above 0.35 (a scribble read small); a 0.4+ letter is real lettering read unsurely", () => {
  expect(faint({ letters: 1, peak: 0.27 })).toBe(true); // ja-fix p69's jagged bubble read "之"
  expect(faint({ letters: 2, peak: 0.34 })).toBe(true);
  expect(faint({ letters: 2, peak: 0.45 })).toBe(false); // ふむ…… reads 0.48, a lone bold あ？ 0.55
  expect(faint({ peak: 0.1 })).toBe(false); // no letter at all
});

test("stray: a short vertical reading of Latin letters and digits only is strokes misread, not lettering", () => {
  expect(stray("rc9")).toBe(true); // ja-fix p68's jagged bubble at 0.6x, JPEG q80
  expect(stray("yー2")).toBe(true);
  expect(stray("VC2Y\ny")).toBe(true);
  expect(stray("12")).toBe(true);
  expect(stray("u")).toBe(true); // ja-fix p69's jagged bubble at 0.75x: evidence only with the size of the crop (see pipeline)
  expect(stray("……")).toBe(false); // no letter or digit
  expect(stray("………1：")).toBe(true); // a real "……!!" bubble read so: small crops are kept by the size gate (pipeline)
  expect(stray("vツ")).toBe(false); // kana
  expect(stray("ＳＥＸ好き")).toBe(false);
  expect(stray("ab\ncd\nef")).toBe(false); // six glyphs
});

test("a vertical bar is the long-vowel mark unless it starts a column or follows a digit, then the numeral", () => {
  expect(barGlyph("ようこそ", "♥")).toBe("ー");
  expect(barGlyph("ボックス", "")).toBe("ー");
  expect(barGlyph("君", "お")).toBe("ー");
  expect(barGlyph("", "３")).toBe("１");
  expect(barGlyph("", "3")).toBe("1");
  expect(barGlyph("", "名")).toBe("一");
  expect(barGlyph("１０", "０")).toBe("１");
  expect(barGlyph("１", "")).toBe("一");
  expect(barGlyph("Ｖ", "Ｐ")).toBe("Ｉ");
  expect(barGlyph("V", "P")).toBe("I");
  expect(barGlyph("Ｖ", "")).toBe("ー");
});

test("single-page readers share context without mixing works", () => {
  for (const [a, b] of [
    ["https://gallery.example/g/1001/", "https://gallery.example/g/1001/5/"],
    ["https://mangadex.org/chapter/abc-uuid", "https://mangadex.org/chapter/abc-uuid/3"],
    ["https://reader.test/viewer?book=7&page=1", "https://reader.test/viewer?page=8&book=7"],
    ["https://reader.test/webtoon/story/chapter-1", "https://reader.test/webtoon/story/chapter-2"],
  ]) expect(series(a!)).toBe(series(b!));
  expect(series("https://gallery.example/g/1001/")).not.toBe(series("https://gallery.example/g/1002/"));
  expect(series("https://mangadex.org/chapter/a")).not.toBe(series("https://mangadex.org/chapter/b"));
});

test("CJK line resize keeps a 1 px stroke dark when enlarging (bilinear leaves ~160) and flat paper flat both ways", () => {
  const flat = (n: number, v: number) => ({ d: new Uint8ClampedArray(n * n * 4).fill(v), w: n, h: n });
  const s = flat(20, 255);
  for (let y = 0; y < 20; y++) s.d[(y * 20 + 10) * 4] = s.d[(y * 20 + 10) * 4 + 1] = s.d[(y * 20 + 10) * 4 + 2] = 128;
  const big = cjkLine(s, 38, 38);
  expect(Math.min(...Array.from({ length: 38 }, (_, x) => big.d[(19 * 38 + x) * 4]!))).toBeLessThan(140);
  expect(big.d[0]).toBe(255);
  for (const n of [20, 96]) expect(new Set(cjkLine(flat(n, 200), 48, 48).d.filter((_, i) => i % 4 < 3))).toEqual(new Set([200]));
});
