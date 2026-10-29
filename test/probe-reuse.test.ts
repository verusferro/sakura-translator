import { expect, test } from "bun:test";
import { analyzeImage, type Env } from "../src/pipeline";
import { DEFAULTS } from "../src/settings";
import type { Lang } from "../src/ocr";

// Four text boxes: the three biggest are probed ("auto" answers `<lang>\n<text>`); only the fourth is read on its own.
// The probe of a region whose language lost the vote (or Chinese, or a bare id) is read again.
const boxes = [100, 100, 300, 160, 100, 200, 280, 240, 100, 280, 260, 310, 100, 350, 200, 370];
const run = async (auto: (n: number) => string, final: Lang) => {
  const asked: string[] = [];
  let probes = 0;
  const env: Env = {
    settings: DEFAULTS, log() {}, patch: async () => "AA==",
    detect: async () => ({ labels: [2, 2, 2, 2], boxes, scores: [0.9, 0.9, 0.9, 0.9] }),
    ocr: async (_img, lang) => { asked.push(lang); return { text: lang === "auto" ? auto(probes++) : `${lang}:read`, ruby: [] }; },
  };
  const a = await analyzeImage(env, { data: new Uint8ClampedArray(720 * 600 * 4).fill(255), width: 720, height: 600 });
  expect(a.lang).toBe(final);
  return { asked, srcs: a.regions.map((r) => r.src) };
};

test("probe readings of the big regions are used instead of reading them again", async () => {
  const same = await run(() => "japanese\n何を", "japanese");
  expect(same.asked.filter((l) => l === "japanese")).toHaveLength(1);
  expect(same.srcs).toEqual(["何を", "何を", "何を", "japanese:read"]);

  const mixed = await run((n) => (n === 2 ? "korean\n뭐" : "japanese\n何を"), "japanese"); // the smallest of the three loses the vote
  expect(mixed.asked.filter((l) => l === "japanese")).toHaveLength(2);
  expect(mixed.srcs).toEqual(["何を", "何を", "japanese:read", "japanese:read"]);

  const bare = await run(() => "chinese", "chinese"); // no reading offered: all four are read
  expect(bare.asked.filter((l) => l === "chinese")).toHaveLength(4);
});

test("an empty minority-language region is recovered without changing the page language", async () => {
  const asked: string[] = [];
  const env: Env = {
    settings: DEFAULTS, log() {}, patch: async () => "AA==",
    detect: async () => ({ labels: [2, 2, 2, 2], boxes, scores: [0.9, 0.9, 0.9, 0.9] }),
    ocr: async (img, lang) => {
      asked.push(`${img.width}:${lang}`);
      if (img.width === 112) return { text: lang === "auto" ? "japanese\nありがとう" : "", ruby: [] };
      return { text: lang === "auto" ? "latin\nGood morning" : "Good morning", ruby: [] };
    },
  };
  const a = await analyzeImage(env, { data: new Uint8ClampedArray(720 * 600 * 4).fill(255), width: 720, height: 600 });
  expect(a.lang).toBe("latin");
  expect(a.regions.at(-1)!.src).toBe("ありがとう");
  expect(asked.filter((s) => s === "112:auto")).toHaveLength(1);
});

// The two biggest regions are probed. Area is no evidence: a big region of art read as a few unsure Latin letters (mass 2.5) loses to a small one read
// confidently in another script, also to a Chinese one that comes back as a bare id (it has no letters to count, only its mass).
test("the page language goes to the script read with the most confidence, not to the largest region", async () => {
  const run = async (small: { text: string; mass: number }) => (await analyzeImage({
    settings: DEFAULTS, log() {}, patch: async () => "AA==",
    detect: async () => ({ labels: [2, 2], boxes: [100, 100, 400, 300, 100, 400, 200, 440], scores: [0.9, 0.9] }),
    ocr: async (img, lang) => (lang !== "auto" ? { text: "read", ruby: [] } : img.width > 250 ? { text: "latin\na c a EnolOo", mass: 2.5, ruby: [] } : { ...small, ruby: [] }),
  }, { data: new Uint8ClampedArray(720 * 600 * 4).fill(255), width: 720, height: 600 })).lang;
  expect(await run({ text: "japanese\nやがて", mass: 5 })).toBe("japanese");
  expect(await run({ text: "chinese", mass: 8 })).toBe("chinese");
  expect(await run({ text: "japanese\nやがて", mass: 1.6 })).toBe("latin");
});

test("an OCR failure rejects analysis instead of being cached as an empty reading", async () => {
  const env: Env = {
    settings: DEFAULTS, log() {}, patch: async () => "AA==",
    detect: async () => ({ labels: [2], boxes: boxes.slice(0, 4), scores: [0.9] }),
    ocr: async () => { throw new Error("recognizer unavailable"); },
  };
  await expect(analyzeImage(env, { data: new Uint8ClampedArray(720 * 600 * 4).fill(255), width: 720, height: 600 })).rejects.toThrow("recognizer unavailable");
});

// 720×1000 is two detector tiles (tops 0 and 280): their seams are y=280 and y=720. Each tile reports its own view
// (page y = tile y + top) of the same tall box, cut at the seam, so the two halves overlap in y.
test("halves of one box cut by a tile seam become one region; neighbouring columns stay separate", async () => {
  const run = async (second: number[]) => {
    let call = 0;
    const env: Env = {
      settings: DEFAULTS, log() {}, patch: async () => "AA==",
      detect: async () => ({ labels: [2], boxes: call++ === 0 ? [100, 500, 200, 720] : second, scores: [0.9] }),
      ocr: async (_img, lang) => ({ text: lang === "auto" ? "japanese\nあ" : "あ", ruby: [] }),
    };
    return (await analyzeImage(env, { data: new Uint8ClampedArray(720 * 1000 * 4).fill(255), width: 720, height: 1000 })).regions;
  };
  const merged = await run([100, 400, 200, 600]); // page y 680..880: same x-extent, 40 px under the first half
  expect(merged).toHaveLength(1);
  expect(merged[0]!.box).toMatchObject({ x1: 100, y1: 500, x2: 200, y2: 880 });
  expect(await run([230, 400, 330, 600])).toHaveLength(2); // beside it, not the same box
});
