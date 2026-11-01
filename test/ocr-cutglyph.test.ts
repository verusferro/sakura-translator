import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createOcr, extended, unread } from "../src/ocr";

// A brush shout "采到咯！" (glyphs about 150 px): at the detector's usual scale its boxes end inside the last glyph, the border flood takes that glyph's body (it touches
// the box's edge), its cell reads nothing and the shout read "采到". A cell with ink that read nothing is read again at the coarser scale, which boxes the lettering whole.
// The crop comes from a local page (fixtures are not in git): the test skips where it is missing.
const page = new URL("../fixtures/books/zh-b1/9.jpg", import.meta.url).pathname, models = "models/ocr/";
const have = existsSync(page) && existsSync(`${models}det.onnx`) && existsSync(`${models}rec-cjk.onnx`) && Bun.which("convert") !== null;
test.skipIf(!have)("a glyph the detector's box cut is read when the crop is read again at the coarser scale", async () => {
  const [w, h, x, y] = [307, 759, 553, 934];
  const raw = Bun.spawn(["convert", `${page}[0]`, "-crop", `${w}x${h}+${x}+${y}`, "+repage", "-depth", "8", "rgba:-"], { stdout: "pipe" });
  const d = new Uint8ClampedArray(await new Response(raw.stdout).arrayBuffer());
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  for (const lang of ["chinese", "japanese"] as const) expect((await ocr({ d, w, h }, lang)).text, lang).toStartWith("采到咯");
}, 60_000);

// Jump p8's top-left balloon (columns 金も無えし / ヤれもしねえ女 / 興味ねえわ!!): the detector's boxes of the first two columns end a pixel short of the last glyph (し, 女), the border flood takes both
// whole (no cell is left for them, so no cell was `unread`) and the え in front of the cut read 元. The crop is read again at the coarser scale and that reading stands.
const jump = new URL("../fixtures/jump/ja-dandadan-1/008.jpg", import.meta.url).pathname;
test.skipIf(!(existsSync(jump) && have))("glyphs the border flood took past a column's grid are read when the crop is read again", async () => {
  const [w, h, x, y] = [142, 205, 169, 113];
  const raw = Bun.spawn(["convert", `${jump}[0]`, "-crop", `${w}x${h}+${x}+${y}`, "+repage", "-depth", "8", "rgba:-"], { stdout: "pipe" });
  const d = new Uint8ClampedArray(await new Response(raw.stdout).arrayBuffer());
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  const text = (await ocr({ d, w, h }, "japanese")).text;
  expect(text).toContain("無えし");
  expect(text).toContain("ねえ女");
}, 60_000);

test("a second reading stands only where it adds glyphs at the ends of the lines of the first", () => {
  expect(extended("采到", "采到咯！")).toBe(true);
  expect(extended("没事的\n你要是习惯\n我才会不高", "没事的\n你要是习惯了\n我才会不高")).toBe(true);
  expect(extended("话说\n的手感", "话说\n三的手感")).toBe(false); // a glyph at the start of a line: every one of those in the sweep was a stray stroke
  expect(extended("采到", "采到")).toBe(false); // nothing added
  expect(extended("続きして\nいいぞ", "続きしてー\nい系いぞし")).toBe(false); // a glyph in the middle of a line
  expect(extended("我慢なん\nつ", "我慢なんて\nっ")).toBe(false); // a glyph read differently with nothing added
  expect(extended("只有", "只有我\n他")).toBe(false); // another line
  expect(extended("金も無元\nヤれもしねえ", "金も無えし\nヤれもしねえ女")).toBe(true); // the glyph next to the cut read differently, every one before it kept
  expect(extended("劉", "營國")).toBe(false); // a one-glyph line has nothing to compare
  expect(extended("金も無元", "金え無えし")).toBe(false); // a glyph before the last read differently
  expect(extended("金も無元", "金も無え")).toBe(false); // not longer
  expect(extended("ゲリライベン\nサプライ\nボックスー", "ゲリライベント\n『サプライズ\nボックスーヘ")).toBe(true); // the retry also finds the bracket the first reading missed at a line's start
  expect(extended("サプライ", "『サプライ")).toBe(true);
  expect(extended("『サプライ", "『サプライ")).toBe(false);
});

test("a column's first or last cell that holds ink and read nothing is a cut glyph, a middle cell is not", () => {
  const need = 100;
  expect(unread(["采", "到", ""], [900, 900, 10], [0, 0, 900], ["", "", ""], need)).toBe(true); // the flood took the last glyph
  expect(unread(["", "到", "咯"], [10, 900, 900], [500, 0, 0], ["", "", ""], need)).toBe(true); // a grid fitted a cell off leaves the first one empty
  expect(unread(["采", "", "咯"], [900, 10, 900], [0, 900, 0], ["", "", ""], need)).toBe(false); // a box never ends in the middle of a column
  expect(unread(["采", "到", ""], [900, 900, 10], [0, 0, 50], ["", "", ""], need)).toBe(false); // too little ink to be a glyph
  expect(unread(["采", "到", ""], [900, 900, 10], [0, 0, 900], ["", "", "bar"], need)).toBe(false); // read by its shape
  expect(unread(["采", "到"], [900, 900], [0, 0], ["", ""], need, [0, 300])).toBe(true); // the flood took a whole glyph past the grid: no cell was left for it
  expect(unread(["采", "到"], [900, 900], [0, 0], ["", ""], need, [250, 0])).toBe(true); // and one before it
  expect(unread(["采", "到"], [900, 900], [0, 0], ["", ""], need, [60, 90])).toBe(false); // too little ink to be a glyph
});
