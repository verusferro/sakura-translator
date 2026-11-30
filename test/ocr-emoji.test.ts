import { expect, test } from "bun:test";
import { bestStep, emojiMask } from "../src/ocr";

// The dictionary the recognizer reads through (output 0 is the blank): the emoji a drawn "!?" pair was read as, text symbols, kana.
const chars = ["え", "🎶", "🙌", "n", "♥", "‼", "☆", "❗"];
const C = chars.length + 1;

test("the emoji of the dictionary are banned and the text symbols are not", () => {
  expect([...emojiMask(chars, C)]).toEqual([0, 0, 1, 1, 0, 0, 0, 0, 1]);
});

// ja-b3 p1's "え!?" crop, the step of the "!": 🎶 at 0.64, 🙌 at 0.26, every real character under 0.03 (the blank 0.05).
const step = Float32Array.from([0.05, 0.01, 0.64, 0.26, 0.02, 0.005, 0.005, 0.005, 0.005]);

test("a step only emoji claim reads as the blank or a weak character, never as the emoji", () => {
  expect(bestStep(step, 0, C, undefined, new Uint8Array(C))).toBe(2); // unbanned: the emoji 🎶 wins at 0.64
  const banned = emojiMask(chars, C), best = bestStep(step, 0, C, undefined, banned);
  expect(banned[best]).toBe(0);
  expect(step[best]).toBeLessThan(0.1); // the reading stays honest about it: the crop turns weak, not sure of a picture
});

test("a text symbol wins its step as before, and `allowed` still restricts", () => {
  const heart = Float32Array.from([0.05, 0.06, 0.1, 0.1, 0.01, 0.6, 0.01, 0.01, 0.01]);
  expect(bestStep(heart, 0, C, undefined, emojiMask(chars, C))).toBe(5);
  const onlyKana = Uint8Array.from([0, 1, 0, 0, 0, 0, 0, 0, 0]);
  expect(bestStep(heart, 0, C, onlyKana, emojiMask(chars, C))).toBe(1);
});
