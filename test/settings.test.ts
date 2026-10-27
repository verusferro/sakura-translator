import { expect, test } from "bun:test";
import { AHEAD_MAX, aheadOf, DEFAULTS, modelTag, normalize } from "../src/settings";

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

// Better Japanese OCR, Best Japanese OCR and Better erase were once switches; the quality features are always on now.
test("saved switches of the removed quality modes are ignored: not kept, not in the cache tag", () => {
  const old = Object.fromEntries([...["better", "best"].map((m) => `${m}JapaneseOcr`), "better" + "Erase"].map((k) => [k, true]));
  const s = normalize({ ...old, ahead: 5 });
  expect(s).toEqual({ ...normalize({ ahead: 5 }) });
  for (const k of Object.keys(old)) expect(k in s).toBe(false);
  expect(modelTag(s)).toBe(modelTag(normalize(undefined)));
  expect(Object.keys(DEFAULTS).some((k) => k in old)).toBe(false);
});
