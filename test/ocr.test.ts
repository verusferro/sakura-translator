import { expect, test } from "bun:test";
import { pickLang, type Reading } from "../src/ocr";
import { series } from "../src/series";

test("confidence probe distinguishes CJK from Hangul garbage and Latin", () => {
  const probe = (korean: Reading, cjk: Reading, latin: Reading) => pickLang({ korean, cjk, latin });
  expect(probe({ text: "거기다 강의 녹취록은", score: 26.7 }, { text: "漢文字", score: 2 }, { text: "OLF", score: 5.5 })).toBe("korean");
  expect(probe({ text: "한", score: 0.8 }, { text: "好热……", score: 3 }, { text: "", score: 0 })).toBe("chinese");
  expect(probe({ text: "", score: 0 }, { text: "あれなんか", score: 5 }, { text: "", score: 0 })).toBe("japanese");
  expect(probe({ text: "OPPA LEVANTATE", score: 46.4 }, { text: "OPPA LEVANTATE", score: 42.2 }, { text: "¡OPPA, LEVÁNTATE!", score: 47.1 })).toBe("latin");
  expect(probe({ text: "", score: 0 }, { text: "?", score: 0.6 }, { text: "", score: 0 })).toBe("");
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
