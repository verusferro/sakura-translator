import { expect, test } from "bun:test";
import { DEFAULTS, voiceOf } from "../src/settings";
import { analyzeImage, letterRooms, type Unit } from "../src/pipeline";

test("a voice has its own font: thoughts and narration, an emphasized line of speech, and a crying or monster voice over any of them; a quiet line never shouts", () => {
  expect([voiceOf({ kind: "thought", emphasis: true }), voiceOf({ kind: "narration" }), voiceOf({ kind: "speech", emphasis: true }), voiceOf({ kind: "shout", emphasis: true })]).toEqual(["thought", "narration", "shout", "shout"]);
  expect([voiceOf({ kind: "speech" }), voiceOf({ kind: "whisper", emphasis: true }), voiceOf({ kind: "sign", emphasis: true })]).toEqual([undefined, undefined, undefined]);
  expect([voiceOf({ kind: "thought", emphasis: true, voice: "cry" }), voiceOf({ kind: "narration", voice: "monster" }), voiceOf({ kind: "shout", voice: "cry" }), voiceOf({ kind: "speech", voice: "monster" })]).toEqual(["cry", "monster", "cry", "monster"]);
  expect([voiceOf({ kind: "sign", voice: "typed" }), voiceOf({ kind: "chat", voice: "typed" }), voiceOf({ kind: "sign" })]).toEqual(["typed", "typed", undefined]);
});

test("a thick line with an exclamation mark, or any the model calls a shout, gets emphasis; a calm thick one does not", async () => {
  const run = async (pens: number[], text: string, kind = "speech") => {
    const width = 720, height = 600, data = new Uint8ClampedArray(width * height * 4).fill(255);
    const boxes = pens.flatMap((pen, i) => {
      const y = 60 + i * 180;
      for (let x = 110; x < 230; x += 20) for (let j = y + 10; j < y + 50; j++) for (let k = 0; k < pen; k++) {
        const p = (j * width + x + k) * 4;
        data[p] = data[p + 1] = data[p + 2] = 0;
      }
      return [60, y - 40, 300, y + 100, 100, y, 240, y + 60];
    });
    const page = await analyzeImage({
      settings: DEFAULTS, lang: "korean", log() {}, patch: async () => "AA==",
      detect: async () => ({ labels: pens.flatMap(() => [0, 1]), boxes, scores: pens.flatMap(() => [0.9, 0.9]) }),
      ocr: async () => ({ text, ruby: [] }),
      replies: { get: async () => ({ glossary_add: {}, items: pens.map((_, i) => ({ id: i + 1, kind, en: "Hello" })) }), set: async () => { throw new Error("expected a stored reply"); } },
    }, { data, width, height });
    return (await page.translate({ previous: [], glossary: {} })).map((u) => !!u.emphasis);
  };
  expect(await run([8, 3, 3], "안녕하세요!!")).toEqual([true, false, false]);
  expect(await run([8, 3, 3], "안녕하세요")).toEqual([false, false, false]); // a name or a strange voice is drawn thick too
  expect(await run([8, 8, 8], "안녕하세요!!")).toEqual([false, false, false]); // the page's own weight
  expect(await run([3, 3, 3], "안녕하세요", "shout")).toEqual([true, true, true]); // a cut-off shout ends without one
});

test("each part of a joined balloon keeps its crying or monster voice, and the whole has one when it cannot split", () => {
  const rows = (x1: number, x2: number) => ({ y0: 200, step: 4, spans: Array.from({ length: 50 }, (): [number, number] => [x1, x2]) }), cell = (x: number) => ({ x1: x - 20, y1: 220, x2: x + 20, y2: 380 });
  const u: Unit = { box: cell(150), area: cell(150), bg: [255, 255, 255], fg: [0, 0, 0], en: "", src: "", kind: "speech", chat: false, interior: rows(100, 400) };
  letterRooms([u], [{ said: ["Wah!", "Grr!"], seeds: [[150, 300], [330, 300]], texts: [cell(150), cell(330)], srcs: ["あ", "い"], spoken: [{ kind: "speech", voice: "cry" }, { kind: "speech", voice: "monster" }], floods: [rows(100, 240), rows(260, 400)], bubble: true, rtl: true }], [{ interior: { ...rows(100, 400), lobes: [rows(100, 240), rows(260, 400)] } }]);
  expect(Object.fromEntries((u.parts ?? u.rooms)!.map((p) => [p.en, voiceOf({ kind: p.kind!, emphasis: p.emphasis, voice: p.voice })]))).toEqual({ "Wah!": "cry", "Grr!": "monster" });
});

test("each half of a joined balloon has its own voice, whichever was read first", () => {
  const rows = (x1: number, x2: number) => ({ y0: 200, step: 4, spans: Array.from({ length: 50 }, (): [number, number] => [x1, x2]) }), cell = (x: number) => ({ x1: x - 20, y1: 220, x2: x + 20, y2: 380 });
  const lettered = (seeds: [number, number][], peanut: boolean) => {
    const u: Unit = { box: cell(150), area: cell(150), bg: [255, 255, 255], fg: [0, 0, 0], en: "", src: "", kind: "speech", chat: false, interior: rows(100, 400) };
    letterRooms([u], [{ said: ["Hey!!", "and so it goes on"], seeds, texts: seeds.map(([x]) => cell(x)), srcs: ["あ", "い"], spoken: [{ kind: "shout", emphasis: true }, { kind: "thought" }], floods: [rows(100, 240), rows(260, 400)], bubble: true, rtl: true }], [{ interior: { ...rows(100, 400), ...(peanut && { lobes: [rows(100, 240), rows(260, 400)] }) } }]);
    return Object.fromEntries((u.parts ?? u.rooms)!.map((p) => [p.en, voiceOf({ kind: p.kind!, emphasis: p.emphasis })]));
  };
  for (const peanut of [true, false]) for (const seeds of [[[150, 300], [330, 300]], [[330, 300], [150, 300]]] as [number, number][][])
    expect(lettered(seeds, peanut)).toEqual({ "Hey!!": "shout", "and so it goes on": "thought" });
});
