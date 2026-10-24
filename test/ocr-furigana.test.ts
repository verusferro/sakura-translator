import { expect, test } from "bun:test";
import { rubyBeside } from "../src/ocr";

test("vertical ruby belongs only to the nearby larger column on its left", () => {
  const base = { x1: 30, x2: 77, y1: 9, y2: 366 };
  const ruby = { x1: 85, x2: 103, y1: 66, y2: 207 };
  expect(rubyBeside(ruby, base)).toBe(true);
  expect(rubyBeside(base, ruby)).toBe(false);
  expect(rubyBeside({ ...ruby, x1: 120, x2: 138 }, base)).toBe(false);
  expect(rubyBeside({ ...ruby, x2: 120 }, base)).toBe(false);
  expect(rubyBeside({ ...ruby, y1: 400, y2: 500 }, base)).toBe(false);
  expect(rubyBeside({ ...ruby, x2: 88 }, base)).toBe(false);
});
