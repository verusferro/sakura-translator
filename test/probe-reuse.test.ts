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

// A region whose own probe read another language than the page's keeps that reading when the page-language recognizer reads less of it
// (a Latin model has no Hangul: a Korean title on a Spanish page came back as "i"); one that reads more of it still wins.
test("a probed region of another language keeps its own reading when the page-language read holds fewer letters", async () => {
  const run = async (latin: string, korean = "야간\n경비원") => (await analyzeImage({
    settings: DEFAULTS, log() {}, patch: async () => "AA==",
    detect: async () => ({ labels: [2, 2, 2], boxes: [100, 100, 400, 300, 100, 350, 400, 540, 100, 560, 300, 590], scores: [0.9, 0.9, 0.9] }),
    ocr: async (img, lang) => (img.height < 60 ? { text: lang === "auto" ? `korean\n${korean}` : lang === "latin" ? latin : "", mass: 3, ruby: [] } : { text: lang === "auto" ? "latin\nBUENOS DIAS" : "BUENOS DIAS", mass: 40, ruby: [] }),
  }, { data: new Uint8ClampedArray(720 * 600 * 4).fill(255), width: 720, height: 600 })).regions.map((r) => r.src);
  expect(await run("i")).toContain("야간\n경비원");
  expect(await run("QUE DICES")).not.toContain("야간\n경비원");
  expect(await run("i", "한안")).not.toContain("한안"); // two glyphs are too weak a reading to replace the page-language one (VOTE_LETTERS)
});

// Latin is read by every recognizer, so a Latin probe is no reason to prefer it to the page-language read ("TE t\nTL L:" off a Chinese bubble that reads "去打工?").
test("a probed Latin region on a CJK page is read in the page language", async () => {
  const srcs = (await analyzeImage({
    settings: DEFAULTS, log() {}, patch: async () => "AA==",
    detect: async () => ({ labels: [2, 2, 2], boxes: [100, 100, 400, 300, 100, 350, 400, 540, 100, 560, 300, 590], scores: [0.9, 0.9, 0.9] }),
    ocr: async (img, lang) => (img.height < 60 ? { text: lang === "auto" ? "latin\nTE t\nTL L:" : "去打工?", mass: 3, ruby: [] } : { text: lang === "auto" ? "chinese" : "你好吗", mass: 40, ruby: [] }),
  }, { data: new Uint8ClampedArray(720 * 600 * 4).fill(255), width: 720, height: 600 })).regions.map((r) => r.src);
  expect(srcs).toContain("去打工?");
});

// A Chinese probe returns the bare id, so it brings its own letter count: with a series language known it overrules it only with three letters, like any probe.
test("a Chinese probe overrules the series language with its letters, not its bare id", async () => {
  const run = async (letters: number) => (await analyzeImage({
    settings: DEFAULTS, log() {}, patch: async () => "AA==",
    detect: async () => ({ labels: [2], boxes: [100, 100, 300, 300], scores: [0.9] }),
    ocr: async (_img, lang) => (lang === "auto" ? { text: "chinese", mass: 9, letters, ruby: [] } : { text: "read", ruby: [] }),
    lang: "korean",
  }, { data: new Uint8ClampedArray(720 * 600 * 4).fill(255), width: 720, height: 600 })).lang;
  expect(await run(12)).toBe("chinese");
  expect(await run(2)).toBe("korean");
});

test("an OCR failure rejects analysis instead of being cached as an empty reading", async () => {
  const env: Env = {
    settings: DEFAULTS, log() {}, patch: async () => "AA==",
    detect: async () => ({ labels: [2], boxes: boxes.slice(0, 4), scores: [0.9] }),
    ocr: async () => { throw new Error("recognizer unavailable"); },
  };
  await expect(analyzeImage(env, { data: new Uint8ClampedArray(720 * 600 * 4).fill(255), width: 720, height: 600 })).rejects.toThrow("recognizer unavailable");
});

// "auto" answers a Chinese crop with the bare id and its letter count only: the recognizer that read it is the Japanese-settings one, so its text is not the Chinese reading (ocr.ts `script`).
test("a Chinese sign on a Latin page is read as Chinese when its probe is sure and the Chinese read holds more letters than the page-language read", async () => {
  const run = async (letters: number, latin: string, chinese = "你好吗") => (await analyzeImage({
    settings: DEFAULTS, log() {}, patch: async () => "AA==",
    detect: async () => ({ labels: [2, 2, 2], boxes: [100, 100, 400, 300, 100, 350, 400, 540, 100, 560, 300, 590], scores: [0.9, 0.9, 0.9] }),
    ocr: async (img, lang) => (img.height < 60 ? { text: lang === "auto" ? "chinese" : lang === "chinese" ? chinese : latin, mass: 3, letters, ruby: [] } : { text: lang === "auto" ? "latin\nBUENOS DIAS" : "BUENOS DIAS", mass: 40, ruby: [] }),
  }, { data: new Uint8ClampedArray(720 * 600 * 4).fill(255), width: 720, height: 600 })).regions.map((r) => r.src);
  expect(await run(4, "i")).toContain("你好吗");
  expect(await run(4, "QUE DICES")).not.toContain("你好吗"); // the page-language read holds more letters
  expect(await run(2, "i")).not.toContain("你好吗"); // two glyphs are too weak (VOTE_LETTERS)
});
test("an unprobed region that read nothing on a Latin page is read as Chinese when it asks and answers Chinese", async () => {
  const asked: string[] = [];
  const srcs = (await analyzeImage({
    settings: DEFAULTS, log() {}, patch: async () => "AA==",
    detect: async () => ({ labels: [2, 2, 2, 2], boxes, scores: [0.9, 0.9, 0.9, 0.9] }),
    ocr: async (img, lang) => {
      if (img.width !== 112) return { text: lang === "auto" ? "latin\nGood morning" : "Good morning", ruby: [], mass: 20 };
      asked.push(lang);
      return { text: lang === "auto" ? "chinese" : lang === "chinese" ? "你好吗" : "", ruby: [], ...(lang === "auto" && { mass: 3, letters: 3 }) };
    },
  }, { data: new Uint8ClampedArray(720 * 600 * 4).fill(255), width: 720, height: 600 })).regions.map((r) => r.src);
  expect(srcs.at(-1)).toBe("你好吗");
  expect(asked).toContain("chinese");
});

// One crop's worker error or deadline leaves that region as drawn; the page is still read, and a failed probe casts no vote.
test("a crop whose OCR fails is left unread and the rest of the page is read; a failed probe casts no vote; all crops failing fails the page", async () => {
  const logs: string[] = [];
  const run = async (fails: (img: { width: number; height: number }, lang: string) => boolean) => {
    const env: Env = {
      settings: DEFAULTS, log: (m) => logs.push(m), patch: async () => "AA==",
      detect: async () => ({ labels: [2, 2, 2, 2], boxes, scores: [0.9, 0.9, 0.9, 0.9] }),
      ocr: async (img, lang) => { if (fails(img, lang)) throw new Error("worker deadline"); return { text: lang === "auto" ? "japanese\n何を" : "何を", ruby: [] }; },
    };
    return analyzeImage(env, { data: new Uint8ClampedArray(720 * 600 * 4).fill(255), width: 720, height: 600 });
  };
  const small = await run((img, lang) => img.width === 112 && lang !== "auto"); // the unprobed fourth region
  expect(small.lang).toBe("japanese");
  expect(small.regions.map((r) => r.src)).toEqual(["何を", "何を", "何を", ""]);
  expect(logs.some((m) => m.includes("ocr failed"))).toBe(true);
  expect((await run((img, lang) => lang === "auto" && img.width > 200)).lang).toBe("japanese"); // the other probes still vote
  await expect(run(() => true)).rejects.toThrow("worker deadline");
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

// In a series known to be Japanese the probes say so (CharSpot then reads first and the three-way guess is not needed), and a region both Japanese readers found nothing in is not asked in every other language.
test("a series known to be Japanese is a hint for the probes, and spares a region that read nothing the other recognizers", async () => {
  const run = async (lang?: Lang, checked?: true) => {
    const asked: [string, string | undefined][] = [];
    const env: Env = {
      settings: DEFAULTS, log() {}, patch: async () => "AA==", ...(lang && { lang }),
      detect: async () => ({ labels: [2, 2, 2, 2], boxes, scores: [0.9, 0.9, 0.9, 0.9] }),
      ocr: async (img, l, series) => { asked.push([l, series]); return { text: l === "auto" ? (img.width > 150 ? "japanese\nこれは何" : "") : "", ruby: [], ...(checked && { checked }) }; }, // the fourth box, the narrowest, reads as nothing
    };
    await analyzeImage(env, { data: new Uint8ClampedArray(720 * 600 * 4).fill(255), width: 720, height: 600 });
    return asked;
  };
  expect(await run("japanese", true)).toEqual([["auto", "japanese"], ["auto", "japanese"], ["auto", "japanese"], ["japanese", undefined]]);
  // while the CharSpot model is still downloading nobody but PP-OCR has looked: the others are asked as before
  expect((await run("japanese")).at(-1)).toEqual(["auto", undefined]);
  expect((await run()).filter(([l]) => l === "auto")).toEqual([["auto", undefined], ["auto", undefined], ["auto", undefined], ["auto", undefined]]);
});

// zh-soshiki-2: a Chinese scanlation whose largest region is a Japanese ad in the margin; the page was read, and its dialogue sent, as Japanese
test("a page that votes Japanese by an ad but reads mostly without kana is a Chinese page; one of kanji signs, or with one odd character, is not", async () => {
  const run = async (texts: string[]) => {
    let n = 0;
    const env: Env = {
      settings: DEFAULTS, log() {}, patch: async () => "AA==",
      detect: async () => ({ labels: [2, 2, 2, 2], boxes, scores: [0.9, 0.9, 0.9, 0.9] }),
      ocr: async (_img, l) => ({ text: l === "auto" ? (n++ === 0 ? "japanese\n大好評発売中のまんが" : "chinese") : l === "japanese" ? texts[(n++) - 3]! : `${l}:read`, ruby: [], ...(l === "auto" && { mass: n === 1 ? 10 : 2, letters: 4 }) }),
    };
    const a = await analyzeImage(env, { data: new Uint8ClampedArray(720 * 600 * 4).fill(255), width: 720, height: 600 });
    return { lang: a.lang, srcs: a.regions.map((r) => r.src) };
  };
  expect(await run(["这个刀好快", "你从什么时候", "是这样吧"])).toEqual({ lang: "chinese", srcs: ["chinese:read", "chinese:read", "chinese:read", "chinese:read"] });
  expect((await run(["緊急事態", "立入禁止", "東京都内"])).lang).toBe("japanese"); // no kana, but nothing Japanese lacks either
  expect((await run(["緊急事態", "立入禁止", "这个刀好快"])).lang).toBe("japanese"); // one such character may be a misread
  expect((await run(["这个刀好快", "是这样吧", "何だこれは"])).lang).toBe("japanese"); // half of the page has kana
});
