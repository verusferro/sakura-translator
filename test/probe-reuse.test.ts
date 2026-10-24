import { expect, test } from "bun:test";
import { analyzeImage, type Env } from "../src/pipeline";
import { DEFAULTS } from "../src/settings";

// Four text boxes: the three biggest are probed ("auto" answers `<lang>\n<text>`); only the fourth is read on its own.
// The probe of a region whose language lost the vote (or Chinese, or a bare id) is read again.
const boxes = [100, 100, 300, 160, 100, 200, 280, 240, 100, 280, 260, 310, 100, 350, 200, 370];
const run = async (auto: (n: number) => string, final: string) => {
  const asked: string[] = [];
  let probes = 0;
  const env: Env = {
    settings: DEFAULTS, log() {}, patch: async () => "AA==",
    detect: async () => ({ labels: [2, 2, 2, 2], boxes, scores: [0.9, 0.9, 0.9, 0.9] }),
    ocr: async (_img, lang) => { asked.push(lang); return lang === "auto" ? auto(probes++) : `${lang}:read`; },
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
