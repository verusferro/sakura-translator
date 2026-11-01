// The erase of lettering of a chromatic pen over lines of another hue (a red title crossing black panel borders): the mask is the pen's own ink, and its growth never takes a line of another hue.
import { expect, test } from "bun:test";
import { clean } from "./erase";
import { keepOwn, ownHue, ownInk, type Mask } from "../src/pixels";

const W = 160, H = 200, RED = [230, 2, 14], ORANGE = [200, 130, 50];
const page = () => {
  const data = new Uint8ClampedArray(W * H * 4).fill(255);
  const rect = (x1: number, y1: number, x2: number, y2: number, c: number[]) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) for (let k = 0; k < 3; k++) data[(y * W + x) * 4 + k] = c[k]!; };
  rect(100, 0, W, H, ORANGE); // art on the right: the surround of the lettering is not flat
  rect(0, 120, W, 122, [0, 0, 0]); // a panel border across the page
  rect(30, 30, 88, 44, RED); rect(30, 30, 44, 118, RED); rect(50, 100, 64, 140, RED); rect(30, 150, 88, 164, RED); // the title (glyphs of 14 px strokes, one stem crossing it), drawn over the border
  return { data, rect };
};
const text = { x1: 20, y1: 24, x2: 100, y2: 176 };
const erase = async (data: Uint8ClampedArray) => {
  const traced: Mask[] = [];
  const result = await clean({ data, width: W, height: H }, [{ text, free: true }], { bubbles: [], ignore: [], log: () => {}, trace: traced, net: { maxSide: 512, run: async (j) => new Uint8Array(j.rgb.length).fill(255) } });
  await result.finished;
  return { cleaned: result.cleaned[0]!, painted: (x: number, y: number) => traced.some((m) => m.m[(y - m.y) * m.w + x - m.x] && x >= m.x && y >= m.y && x < m.x + m.w && y < m.y + m.h) };
};

test("a red title over a black border is erased where it is red, and the border beside it stays", async () => {
  const { data } = page(), { cleaned, painted } = await erase(data);
  expect(cleaned.erased).toBe(true);
  expect(painted(35, 60)).toBe(true); // the lettering
  for (const x of [34, 38, 42, 46, 48, 66, 68]) expect(painted(x, 121)).toBe(false); // the border under the end of one stem and beside the one it crosses (the growth reaches 4 px)
  expect(painted(57, 121)).toBe(true); // the stem itself, where the border runs under it
  expect(painted(28, 60)).toBe(true); // the antialiasing beside a glyph: growth still takes what is no line
});

test("a mask grown past red lettering drops black lines and takes red ink: the hue test tells them apart", () => {
  const { data } = page(), own = ownHue(data, [230, 2, 14])!;
  const i = (x: number, y: number) => (y * W + x) * 4;
  expect([own(i(35, 60)), own(i(10, 121)), own(i(110, 10)), own(i(10, 10))]).toEqual([true, false, false, false]); // red; black; orange (hue 31° against 356°); white
  expect(ownHue(data, [60, 60, 60])).toBeNull(); // a grey pen has no hue to follow
});

test("the pen's own ink in the box includes pale furigana the trace missed, not a pink panel or an orange art line", () => {
  const { data, rect } = page();
  rect(0, 0, 36, 20, [250, 225, 228]); // a pink panel beside the title: saturation 0.1
  rect(30, 0, 34, 14, [170, 108, 118]); // furigana: a pale red of saturation 0.36
  const m = ownInk(data, W, H, { x1: 0, y1: 0, x2: 36, y2: 20 }, [255, 255, 255], ownHue(data, [230, 2, 14])!)!;
  const at = (x: number, y: number) => m.m[(y - m.y) * m.w + x - m.x];
  expect([at(31, 5), at(10, 5)]).toEqual([1, 0]);
  rect(130, 150, 134, 154, [250, 200, 205]); // the pale glow of the lettering: chroma 50, hue of the pen, saturation 0.2
  rect(140, 170, 144, 174, [60, 30, 20]); // a dark brown line of the art: hue 15° against the pen's 356°
  const core: Mask = { x: 0, y: 0, w: W, h: H, m: new Uint8Array(W * H) }, grown: Mask = { x: 0, y: 0, w: W, h: H, m: new Uint8Array(W * H).fill(1) };
  const kept = keepOwn(data, W, grown, core, [255, 255, 255], ownHue(data, [230, 2, 14])!, [230, 2, 14]);
  expect([kept.m[121 * W + 10], kept.m[10 * W + 110], kept.m[60 * W + 35], kept.m[150 * W + 10], kept.m[150 * W + 130], kept.m[170 * W + 140]]).toEqual([0, 1, 1, 1, 1, 0]); // black border and brown line dropped; orange art (not darker than the pen), red, white and the pale glow kept
});
