import { expect, test } from "bun:test";
import { AHEAD_MAX, aheadOf, DEFAULTS, normalize, ocrFlags, ocrModeOf } from "../src/settings";

test("'Pre-translate ahead' is a whole number 0..10, 3 by default, and anything unreadable becomes the default", () => {
  expect(DEFAULTS.ahead).toBe(3);
  expect(AHEAD_MAX).toBe(10);
  expect(normalize(undefined).ahead).toBe(3);
  expect(normalize({}).ahead).toBe(3);
  for (const [saved, want] of [[0, 0], [1, 1], [10, 10], [-4, 0], [11, 10], [999, 10], [2.6, 3], [2.4, 2], [Infinity, 10], [-Infinity, 0]] as const) expect(normalize({ ahead: saved }).ahead).toBe(want);
  for (const junk of ["5", null, true, NaN, {}, []]) expect(normalize({ ahead: junk }).ahead).toBe(3);
  expect(aheadOf(7)).toBe(7);
  expect(normalize({ ahead: 5 }).ahead).toBe(5);
});

test("the three-way Japanese OCR choice round-trips through the two stored switches, and Best never exists without Better", () => {
  expect(ocrFlags("standard")).toEqual({ betterJapaneseOcr: false, bestJapaneseOcr: false });
  expect(ocrFlags("better")).toEqual({ betterJapaneseOcr: true, bestJapaneseOcr: false });
  expect(ocrFlags("best")).toEqual({ betterJapaneseOcr: true, bestJapaneseOcr: true });
  for (const m of ["standard", "better", "best"] as const) expect(ocrModeOf(normalize({ ...DEFAULTS, ...ocrFlags(m) }))).toBe(m);
  expect(ocrModeOf(normalize({ ...DEFAULTS, betterJapaneseOcr: false, bestJapaneseOcr: true }))).toBe("standard");
});
