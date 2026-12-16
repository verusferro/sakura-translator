import { expect, test } from "bun:test";
import { barAtOf, snap, topFor } from "../src/bar-place";

test("a dropped bar lands on the nearer side at the height it was dropped", () => {
  expect(snap(100, 300, 1000, 600)).toEqual({ side: "left", y: 0.5 });
  expect(snap(900, 150, 1000, 600)).toEqual({ side: "right", y: 0.25 });
  expect(snap(500, -40, 1000, 600)).toEqual({ side: "right", y: 0 }); // dragged past the top: clamped
});

test("the saved height survives a smaller window and never puts the bar past an edge", () => {
  expect(topFor({ side: "left", y: 0.5 }, 34, 600)).toBe(283);
  expect(topFor({ side: "left", y: 0.5 }, 34, 300)).toBe(133); // rotated: same share of the window
  expect(topFor({ side: "right", y: 1 }, 34, 600)).toBe(556); // bottom: 10 px inside
  expect(topFor({ side: "right", y: 0 }, 34, 600)).toBe(10);
});

test("a stored position is read only when it is well formed", () => {
  expect(barAtOf({ side: "left", y: 0.3 })).toEqual({ side: "left", y: 0.3 });
  expect(barAtOf(undefined)).toBeUndefined();
  expect(barAtOf({ side: "top", y: 0.3 })).toBeUndefined();
  expect(barAtOf({ side: "left", y: 2 })).toBeUndefined();
});
