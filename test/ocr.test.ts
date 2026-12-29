import { expect, test } from "bun:test";
import { barGlyph, baselineDrop, bulletAt, digitBar, faint, flagged, kanjiRead, koreanLine, latinStands, letterRow, pickLang, scribble, settledStat, stray, tally, trimmed, waveCell, type Reading, type Stat } from "../src/ocr";
import { unsure } from "../src/unsure";
import { cjkLine } from "../src/resample";
import { series } from "../src/series";

test("a drawn-out Japanese shout the Korean net reads as loose strokes is Japanese, and Korean laughter stays Korean", () => {
  const latin: Reading = { text: "", score: 0 }, shout: Reading = { text: "うおおおおお\nおおおおおおお\nおおおおお", score: 17 };
  expect(pickLang({ korean: { text: "ㅎㅎ5\n$ㅎㅎㅎ\nㅎㅎㅎㅎ", score: 16.1 }, cjk: shout, latin })).toBe("japanese");
  expect(pickLang({ korean: { text: "ㅎㅎ\nㅎㅎㅎㅎ\n5ㅎㅎㅎㅎ", score: 19.3 }, cjk: shout, latin })).toBe("japanese"); // even where the Korean net is the surer one
  expect(pickLang({ korean: { text: "ㅎㅎㅎㅎ\nㅎㅎㅎㅎ", score: 8 }, cjk: { text: "おおお", score: 3.5 }, latin })).toBe("korean");
  expect(pickLang({ korean: { text: "ㅋㅋㅋ", score: 3 }, cjk: { text: "==", score: 2.7 }, latin })).toBe("korean");
  expect(pickLang({ korean: { text: "ㅋㅋ 뭐야", score: 4 }, cjk: { text: "ヲヲお", score: 3.9 }, latin })).toBe("korean");
});

test("confidence probe distinguishes CJK from Hangul garbage and Latin", () => {
  const probe = (korean: Reading, cjk: Reading, latin: Reading) => pickLang({ korean, cjk, latin });
  expect(probe({ text: "거기다 강의 녹취록은", score: 26.7 }, { text: "漢文字", score: 2 }, { text: "OLF", score: 5.5 })).toBe("korean");
  expect(probe({ text: "한", score: 0.8 }, { text: "好热……", score: 3 }, { text: "", score: 0 })).toBe("chinese");
  expect(probe({ text: "", score: 0 }, { text: "あれなんか", score: 5 }, { text: "", score: 0 })).toBe("japanese");
  expect(probe({ text: "OPPA LEVANTATE", score: 46.4 }, { text: "OPPA LEVANTATE", score: 42.2 }, { text: "¡OPPA, LEVÁNTATE!", score: 47.1 })).toBe("latin");
  // a Spanish chat screen with one Han name among its lines is Latin; a Chinese crop the Latin recognizer scores higher stays Chinese while Han are half its letters
  expect(probe({ text: "", score: 200.4 }, { text: "o o: ¿No se va a pausar por esto? 早早: Lo recordaré~~", score: 249.2 }, { text: "o o: ¿No se va a pausar por esto? Lo recordaré~~", score: 255.2 })).toBe("latin");
  expect(probe({ text: "", score: 0 }, { text: "你好 VX", score: 3.5 }, { text: "VX", score: 3.9 })).toBe("chinese");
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

test("scribble: four or more recognized letters and none read above 0.6 (two are needed when a Latin letter was read); fewer letters is lettering", () => {
  expect(scribble({ letters: 6, sure: 0 })).toBe(true); // a drawn sound effect read as "像地「ができ。"
  expect(scribble({ letters: 4, sure: 0 })).toBe(true);
  expect(scribble({ letters: 3, sure: 0 })).toBe(false); // a bold two- or three-kana gasp reads as unsurely
  expect(scribble({ letters: 8, sure: 1 })).toBe(false);
  expect(scribble({ letters: 4, sure: 1 })).toBe(false); // ja-b1 p105's bold あぁッ……!? read "ッミユン": ミ at 0.92, a real line
  expect(scribble({ letters: 4, sure: 1 }, true)).toBe(true); // ja-fix p39's ヒュルルルッ read "世定作y": 世 at 0.99 by chance, the other three at 0.29
  expect(scribble({ letters: 4, sure: 2 }, true)).toBe(false);
  expect(scribble({})).toBe(false); // hearts only
});

test("faint: one letter or more and none above 0.35 (a scribble read small); a 0.4+ letter is real lettering read unsurely", () => {
  expect(faint({ letters: 1, peak: 0.27 })).toBe(true); // ja-fix p69's jagged bubble read "之"
  expect(faint({ letters: 2, peak: 0.34 })).toBe(true);
  expect(faint({ letters: 2, peak: 0.45 })).toBe(false); // ふむ…… reads 0.48, a lone bold あ？ 0.55
  expect(faint({ peak: 0.1 })).toBe(false); // no letter at all
});

test("doubt: a non-Japanese reading carries its weakest letter under 0.3, whatever else it holds; `unsure` judges it with the letters of its text", () => {
  const read = (text: string, doubts: [number, number][], lang: "japanese" | "chinese" | "korean" | "latin", vertical: boolean) => flagged({ text, ruby: [] }, { sum: 3, n: 3, ...(doubts.length && { doubts }) }, lang, vertical);
  expect(read("山…\n3月", [[0, 0.16]], "chinese", true).doubt).toBe(0.16); // zh-soshiki-2 p39
  expect(read("최 명하원\n경", [[2, 0.24], [1, 0.29]], "korean", false).doubt).toBe(0.24); // weakest of two letters
  expect(read("電撃", [], "chinese", true).doubt).toBeUndefined(); // the same logo read right: no letter under 0.3
  expect(read("¡SÍ!", [[0, 0.2]], "latin", false).doubt).toBe(0.2);
  expect(read("やだ", [[0, 0.2]], "japanese", true).doubt).toBeUndefined(); // CharSpot reads Japanese
  expect(unsure(6, 0.29)).toBe(true);
  expect(unsure(6, 0.3)).toBe(false); // 0.3 is the cut
  expect(unsure(7, 0.1)).toBe(false);
  expect(unsure(0, 0.1)).toBe(false); // no letter in the text
  expect(unsure(2, undefined)).toBe(false);
});

test("ii before a capital is a pair of opening marks, whatever the line ends in; a single i may be a Turkish İ", () => {
  const read = (text: string) => flagged({ text, ruby: [] }, { sum: 3, n: 3 }, "latin", false).text;
  expect(read("ii¿TE PORTASTE\nMAL, VERDAD?!!")).toBe("¡¡¿TE PORTASTE\nMAL, VERDAD?!!");
  expect(read("iiTE PORTASTE MAL O NO?!!")).toBe("¡¡TE PORTASTE MAL O NO?!!");
  expect(flagged({ text: "iiGANGCHAN,\nFIGHTING!!", ruby: [] }, { sum: 3, n: 3 }, "japanese", false).text).toBe("¡¡GANGCHAN,\nFIGHTING!!");
  expect(read("iiVAMOS.")).toBe("¡¡VAMOS.");
  expect(read("iimIERDA!!")).toBe("¡¡mIERDA!!");
  expect(read("iKI SEBEP!!")).toBe("iKI SEBEP!!");
  expect(read("iiih!!")).toBe("iiih!!");
  expect(read("II EDICIÓN!!")).toBe("II EDICIÓN!!");
});

// 'l' is the recognizer's guess for a bar cell the shape then says is ー (or a dash ―), '…' for dots: no letter of the reading's text, so no doubt of it
test("what a column finally says: a cell a shape replaced or a sideways run took has no letters or doubts, a cell recovered brings its own", () => {
  const cell = (ch: string, v: number) => { const st: Stat = { sum: 0, n: 0 }; tally(st, ch, v); return st; };
  const per = [cell("山", 0.9), cell("l", 0.12), cell("月", 0.95), { sum: 0, n: 0 }, cell("x", 0.1)];
  const kinds = ["", "bar", "", "", ""];
  const settled = settledStat(per, kinds, new Map(), new Map(), new Set());
  expect(settled.ul).toBe(3); // 山, 月, x: the bar's 'l' is no letter
  expect(settled.doubts).toEqual([[2, 0.1]]);
  expect(settledStat(per, kinds, new Map([[4, ""]]), new Map(), new Set()).doubts).toBeUndefined();
  const recovered = settledStat(per, kinds, new Map(), new Map([[3, cell("道", 0.2)]]), new Set());
  expect(recovered.ul).toBe(4); // the cell the first decoding lost counts, with its confidence
  expect(recovered.doubts).toEqual([[2, 0.2], [3, 0.1]]);
});

test("a reading cut by `tidied` keeps the letters and doubts of the glyphs left", () => {
  const st: Stat = { sum: 4, n: 5, ul: 4, doubts: [[3, 0.1], [0, 0.2]] };
  const left = trimmed(st, "山月道z。", "山月道。"); // the stray Latin z was the weak letter
  expect(left.ul).toBe(3);
  expect(left.doubts).toEqual([[0, 0.2]]);
  expect(trimmed(st, "山月道z。", "山月道z。").doubts).toEqual([[3, 0.1], [0, 0.2]]);
});

test("tidying a repeated letter discards only the removed occurrence's doubt", () => {
  const reading = (first: number, last: number) => {
    const st: Stat = { sum: 0, n: 0 };
    for (const [ch, v] of [["z", first], ["山", 0.9], ["月", 0.9], ["z", last]] as const) tally(st, ch, v);
    return trimmed(st, "z山月z", "z山月");
  };
  expect(reading(0.1, 0.9).doubts).toEqual([[0, 0.1]]);
  expect(reading(0.9, 0.1).doubts).toEqual([]);
  const twoLines: Stat = { sum: 0, n: 0 };
  for (const [ch, v] of [["山", 0.9], ["z", 0.1], ["z", 0.2], ["月", 0.9]] as const) tally(twoLines, ch, v);
  expect(trimmed(twoLines, "山z\nz月", "山\nz月").doubts).toEqual([[1, 0.2]]);
});

test("a digit-bearing bar cell keeps its literal letters and their doubts", () => {
  const st: Stat = { sum: 0, n: 0 };
  tally(st, "1", 0.95); tally(st, "l", 0.1);
  expect(settledStat([st], ["bar"], new Map(), new Map(), new Set([0])).doubts).toEqual([[0, 0.1]]);
  expect(settledStat([st], ["bar"], new Map(), new Map(), new Set()).doubts).toBeUndefined();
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

test("flags: a Japanese reading with an unsure glyph is weak (scribble, when CharSpot is unsure too), scribble and faint are told apart, a sideways Latin run or Chinese is left as read", () => {
  const read = (text: string, st: object, lang: "japanese" | "chinese" | "latin", vertical: boolean) => flagged({ text, ruby: [] }, { sum: 3, n: 3, ...st }, lang, vertical);
  expect(read("こんな", { min: 0.35 }, "japanese", true).weak).toBe(true);
  expect(read("こんな", { min: 0.45 }, "japanese", true).weak).toBeUndefined(); // a surer weakest glyph
  expect(read("こんな", { min: 0.35 }, "japanese", false).weak).toBe(true); // by the rows path too
  expect(read("こんな", { min: 0.35 }, "chinese", true)).toEqual({ text: "こんな", ruby: [] }); // Chinese keeps its reading
  expect(read("FETHEL", { min: 0.35, sideways: true }, "japanese", true)).toEqual({ text: "FETHEL", ruby: [] }); // a sideways Latin run is left as read
  expect(read("", { min: 0.1 }, "japanese", true)).toEqual({ text: "", ruby: [] });
  expect(read("像地「ができ。", { letters: 6, peak: 0.47, sure: 0 }, "japanese", true).garbled).toBe(true);
  expect(read("像地「ができ。", { letters: 6, peak: 0.47 }, "japanese", true).faint).toBeUndefined(); // one or the other
  expect(read("之", { letters: 1, peak: 0.27 }, "japanese", true).faint).toBe(true);
  expect(read("rc9", { letters: 3, peak: 0.9 }, "japanese", true).faint).toBe(true); // strokes read as Latin letters, however surely
  expect(read("rc9", { letters: 3, peak: 0.9 }, "japanese", false).faint).toBe(true); // by the rows path too (it was vertical only: ja-fix p39's sign balloon read "L" by rows)
  expect(read("Hello", { letters: 5, peak: 0.55, sure: 0 }, "latin", false).garbled).toBe(true);
  expect(read("世定作y", { min: 0.29, letters: 4, peak: 0.99, sure: 1 }, "japanese", true)).toMatchObject({ weak: true, garbled: true }); // one lucky glyph beside a Latin letter is no lettering
  expect(read("ッミユン", { min: 0.31, letters: 4, peak: 0.92, sure: 1 }, "japanese", true).garbled).toBeUndefined(); // the same count without a Latin letter: ja-b1 p105's gasp
  expect(read("MWWN", { min: 0.24, letters: 4, peak: 0.65, sure: 1 }, "chinese", false).garbled).toBe(true); // a drawing of meat read by the rows path in a Chinese page
  expect(read("Cice", { min: 0.33, letters: 4, peak: 0.6, sure: 1 }, "latin", false).garbled).toBeUndefined(); // a Latin reading's own letters are no evidence
  expect(read("こんなだ", { min: 0.35, letters: 4, peak: 0.9, sure: 2 }, "japanese", true).garbled).toBeUndefined();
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

test("flagged: a rows reading of four or more letters read under 0.54 on average is scribble, one read surely or by the columns path is not (ja-fix p39's sign)", () => {
  const st = (n: number, mean: number, letters = n, sure = 2) => ({ sum: n * mean, n, letters, peak: 0.66, sure, min: 0.3 });
  const sign = { text: "人规\nりめ想", ruby: [] };
  expect(flagged(sign, st(5, 0.47), "japanese", false).garbled).toBe(true);
  expect(flagged(sign, st(5, 0.53), "japanese", false).garbled).toBe(true);
  expect(flagged(sign, st(5, 0.55), "japanese", false).garbled).toBeUndefined(); // 0.54 is the cut
  expect(flagged(sign, st(3, 0.3), "japanese", false).garbled).toBeUndefined(); // fewer letters is no evidence: a bold gasp reads as unsurely
  expect(flagged(sign, st(5, 0.47), "japanese", true).garbled).toBeUndefined(); // the columns path is only weak
  expect(flagged(sign, st(5, 0.47), "latin", false).garbled).toBeUndefined(); // other languages keep their own rules
});
test("flagged: a lone Latin letter on a Japanese rows reading is stray too (faint: the pipeline drops it from a large crop)", () => {
  const st = { sum: 0.67, n: 1, letters: 1, peak: 0.67, min: 0.67 };
  expect(flagged({ text: "L", ruby: [] }, st, "japanese", false).faint).toBe(true);
  expect(flagged({ text: "L", ruby: [] }, st, "latin", false).faint).toBeUndefined();
  expect(flagged({ text: "こ", ruby: [] }, st, "japanese", false).faint).toBeUndefined();
});
// ja-b1 p4: a hand-drawn dripping ごぁ…… on a page where nothing voted a language is read as Korean first: the Korean recognizer's lone "공" at 0.27 was kept and lettered "Gong".
test("flagged: a reading whose surest letter is under 0.35 is faint whichever recognizer read it (the pipeline drops it from a large crop)", () => {
  const st = (peak: number) => ({ sum: peak, n: 1, letters: 1, peak, min: peak });
  for (const lang of ["korean", "latin", "chinese", "japanese"] as const) {
    expect(flagged({ text: "공", ruby: [] }, st(0.27), lang, false).faint).toBe(true);
    expect(flagged({ text: "공", ruby: [] }, st(0.45), lang, false).faint).toBeUndefined();
  }
});

// ja-fix p26, a list item's bullet: the recognizer spreads it over ・ · • ● (0.14 + 0.12 + 0.07 + 0.03 = 0.36 against 0.44 for the blank) and the blank won, so the item lost its bullet.
test("a bullet the recognizer splits over its look-alikes is written when together they hold the step and beat every other character", () => {
  const chars = ["・", "·", "•", "●", "電"], row = (blank: number, ...p: number[]) => [blank, ...p];
  expect(bulletAt(row(0.44, 0.14, 0.12, 0.07, 0.03, 0.02), chars)).toEqual([1, expect.closeTo(0.36, 5)]); // the p26 item: the largest of them is written
  expect(bulletAt(row(0.6, 0.08, 0.07, 0.03, 0.02, 0.2), chars)[0]).toBe(0); // 0.2 of the step: no bullet
  expect(bulletAt(row(0.3, 0.1, 0.1, 0.05, 0.0, 0.45), chars)[0]).toBe(0); // a glyph holds more than all the bullets together: that is no bullet
  expect(bulletAt(row(0.5, 0, 0.3, 0, 0, 0.1), chars)).toEqual([2, expect.closeTo(0.3, 5)]); // one bullet character is enough
  expect(bulletAt(row(0.9, 0, 0, 0, 0, 0.05), chars)).toEqual([0, 0.9]); // nothing: the blank
});

// ja-fix p16, ねぇ♥ねぇ♥: the first small ぇ (17 x 19 px in 27 px glyphs, floating high in its 32 px cell) read 元, so the translator was handed "ね元♥ねぇ♥". A small kana is set on the baseline like horizontal lettering.
test("a small kana floating in its cell is moved down to the baseline, a full-size kana, a stroke and a dot stay", () => {
  const cellH = 32, cw = 27, baseline = cellH - ((cellH - cw) >> 1) - 1;
  expect(baselineDrop(17, 19, 14, cellH, cw)).toBe(baseline - 14); // the ぇ: its ink now ends on the baseline
  expect(baselineDrop(17, 19, baseline, cellH, cw)).toBe(0); // already there
  expect(baselineDrop(17, 19, cellH - 1, cellH, cw)).toBe(0); // below it: never moved up
  expect(baselineDrop(24, 23, 14, cellH, cw)).toBe(0); // a full-size kana (0.89 of the glyph width) is not small
  expect(baselineDrop(22, 3, 14, cellH, cw)).toBe(0); // a dash 一
  expect(baselineDrop(7, 7, 14, cellH, cw)).toBe(0); // a dot
});

// Only a small cell read as a kanji is suspect: kanji fill their cell in vertical text, so a small blob read as one is a small kana misread (p16 元, p53 可). A small cell read as kana is left alone (え/ぇ, ツ/ッ flips are no gain), and no small kana exist on a Chinese page.
test("a small cell is read again only when Japanese and read as a kanji", () => {
  expect(kanjiRead("元", "japanese")).toBe(true);
  expect(kanjiRead("可", "japanese")).toBe(true);
  expect(kanjiRead("ぇ", "japanese")).toBe(false);
  expect(kanjiRead("ッ", "japanese")).toBe(false);
  expect(kanjiRead("`", "japanese")).toBe(false);
  expect(kanjiRead("元", "chinese")).toBe(false);
});

// Japanese OCR faults of phase 8 (P9Japanese).
// A tilde drawn down a vertical column is a thin wave as tall as a cell; the recognizer reads it as a Latin S ("あSSSSS♥", ja-689426 p17, p19, p21, p24).
test("a Latin S in a thin, tall cell is a drawn tilde", () => {
  expect(waveCell("S", [6, 19], 16, 19.5)).toBe(true);
  expect(waveCell("s", [5, 18], 15, 19.5)).toBe(true);
  expect(waveCell("S", [14, 19], 16, 19.5)).toBe(false); // a letter S is nearly as wide as the column
  expect(waveCell("S", [6, 8], 16, 19.5)).toBe(false); // a short speck
  expect(waveCell("L", [6, 19], 16, 19.5)).toBe(false); // another letter keeps its reading
});

// ん― in a bubble was read ん1: the bar is a digit only where a numeral can stand.
test("a bar read as a 1 after kana ends the column as ー, a numeral stays at the start or before a counter", () => {
  expect(digitBar("ん", "")).toBe(false);
  expect(digitBar("ね(にゃ)", "")).toBe(false);
  expect(digitBar("", "名")).toBe(true); // 1名の雌
  expect(digitBar("ほ", "人")).toBe(true); // 1人
  expect(digitBar("１０", "")).toBe(true); // after a digit
  expect(digitBar("ん", "")).toBe(false);
  expect(barGlyph("ん", "")).toBe("ー");
});

test("a Latin reading stands for a Korean one as a word, or where both readers agree", () => {
  expect(latinStands("HEY", "")).toBe(true);
  expect(latinStands("911", "911")).toBe(true);
  expect(latinStands("911!", "9 11")).toBe(true);
  expect(latinStands("Nº 911", "911")).toBe(true); // the digits agree
  expect(latinStands("6", "6")).toBe(false);
  expect(latinStands("Im", "")).toBe(false);
  expect(latinStands(") o", "0")).toBe(false);
});

test("a heart on a tilted line's baseline past its end is that line's", () => {
  const line = Array.from({ length: 6 }, (_, i) => ({ x1: 74 + i * 32, y1: 61 + i * 10.24, x2: 90 + i * 32, y2: 77 + i * 10.24 }));
  expect(letterRow([266, 122, 282, 138], [line])).toBe(0);
});

test("a heart after a tilted line belongs to that line, not to the one under it", () => {
  const line = (top: number) => Array.from({ length: 8 }, (_, i) => ({ x1: i * 40, y1: top + i * 8, x2: i * 40 + 20, y2: top + i * 8 + 20 }));
  expect(letterRow([305, 58, 325, 78], [line(0), line(45)])).toBe(0);
});

test("a surely read Korean line names the language beside a longer English word", () => {
  const rows = (...lines: [string, number][]) => lines.map(([l, p]) => [...l].map((c) => ({ c, p })));
  expect(koreanLine(rows(["SYSTEM", 1], ["경고합니다.", 0.95]))).toBeCloseTo(4.75);
  expect(koreanLine(rows(["SYSTEM", 1], ["경고합", 0.3]))).toBe(0); // the sure letters are the English ones
  expect(koreanLine(rows(["그", 1], ["굿악", 1], ["ES-", 1]))).toBe(0); // strokes of art
  expect(koreanLine(rows(["WARNING경고합니다", 1]))).toBe(0);
  expect(koreanLine(rows(["ㅎㅎㅎㅎ", 1]))).toBe(0); // what おおお looks like
});

test("the confidence of Han and kana is kept apart from the English read beside them", () => {
  const stat: Stat = { sum: 0, n: 0 };
  for (const [c, p] of [...[..."SYSTEM CONFIGURATION"].map((c) => [c, 0.95]), ["一", 0.1], ["あ", 0.1], ["ア", 0.1]] as [string, number][]) tally(stat, c, p);
  expect(stat.sum).toBeGreaterThan(17);
  expect(stat.own).toBeCloseTo(0.3); // less than the 2.43 of a line of 위험해 under it
});
