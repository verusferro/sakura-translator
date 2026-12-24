import { expect, test } from 'bun:test';
import { analyzeImage, isCredit, type Env, type Img } from '../src/pipeline';
import { DEFAULTS } from '../src/settings';
import { asFetch } from "./fetch-mock";

// Abstract balloons only: no supplied story pixels or network calls.
const fixture = (): { img: Img; env: Env; patches: number[] } => {
  const width = 720, height = 720, data = new Uint8ClampedArray(width * height * 4).fill(255);
  const boxes: number[] = [], labels: number[] = [], scores: number[] = [];
  for (const y of [100, 280, 460]) {
    labels.push(0, 1); scores.push(.95, .95); boxes.push(20, y, 110, y + 150, 40, y + 30, 65, y + 120);
    for (let yy = y; yy < y + 150; yy++) for (let x = 20; x < 110; x++) {
      const p = (yy * width + x) * 4; data[p] = data[p + 1] = data[p + 2] = 0;
    }
    for (let yy = y + 40; yy < y + 100; yy++) for (let x = 45; x < 60; x++) {
      const p = (yy * width + x) * 4; data[p] = data[p + 1] = data[p + 2] = 255;
    }
  }
  // Small bubble without a detector text box.
  labels.push(0); scores.push(.95); boxes.push(630, 130, 700, 210);
  for (let y = 155; y < 185; y++) for (let x = 655; x < 675; x++) {
    const p = (y * width + x) * 4; data[p] = data[p + 1] = data[p + 2] = 0;
  }
  let detected = false;
  const patches: number[] = [];
  return { img: { data, width, height }, patches, env: {
    settings: { ...DEFAULTS, provider: 'clinepass', fallback: false, providers: { ...DEFAULTS.providers, clinepass: { key: 'test', model: 'test' } } },
    detect: async () => { if (detected) return { labels: [], boxes: [], scores: [] }; detected = true; return { labels, boxes, scores }; },
    ocr: async (_img, lang) => ({ text: lang === 'auto' ? 'japanese\nはい♥' : 'はい♥', ruby: [] }),
    patch: async (_img, box) => { patches.push(box.y1); return 'AA=='; }, log() {},
  } };
};
test('neutral repeated black balloons and short edge bubble retain IDs and separate erases', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    calls++;
    const request = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number; where: string }[] };
    expect(request.items).toHaveLength(4);
    expect(request.items.every((p) => p.where === 'bubble')).toBe(true);
    return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: request.items.map((p, i) => ({ id: p.id, kind: 'speech', en: i ? '' : 'Yes ♥', same_as: i ? request.items[0]!.id : null })) }) } }] } }));
  }) as typeof fetch;
  try {
    const { env, img, patches } = fixture(), a = await analyzeImage(env, img);
    expect(a.sources).toEqual(['はい♥', 'はい♥', 'はい♥', 'はい♥']);
    const units = await a.translate({ previous: [], glossary: {} });
    expect(units).toHaveLength(4);
    expect(units.map((u) => u.en)).toEqual(Array(4).fill('Yes ♥'));
    expect(new Set(units.map((u) => `${u.area.x1},${u.area.y1}`)).size).toBe(4);
    expect(patches).toHaveLength(4);
    expect(calls).toBe(1);
  } finally { globalThis.fetch = realFetch; }
});
test('a reply with no usable items retries once and fails explicitly before any erase', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = asFetch(async () => { calls++; return new Response(JSON.stringify({ data: { choices: [{ message: { content: '{"items":[]}' } }] } })); });
  try {
    const { env, img, patches } = fixture();
    await expect((await analyzeImage(env, img)).translate({ previous: [], glossary: {} })).rejects.toThrow('Translation returned no usable items');
    expect(calls).toBe(2); expect(patches).toHaveLength(0);
  } finally { globalThis.fetch = realFetch; }
});
test('a reply whose items is not a list is unusable: asked once more, and a good second reply is used', async () => {
  for (const bad of ['{"items":{}}', '{"glossary_add":{}}', '{"items":[],"glossary_add":"x"}']) { // each retry waits the provider layer's real 4 s backoff
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      calls++;
      if (calls === 1) return new Response(JSON.stringify({ data: { choices: [{ message: { content: bad } }] } }));
      const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number }[] };
      return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: items.map((p, i) => ({ id: p.id, kind: 'speech', en: i ? '' : 'Yes', same_as: i ? items[0]!.id : null })) }) } }] } }));
    }) as typeof fetch;
    try {
      const { env, img } = fixture();
      const units = await (await analyzeImage(env, img)).translate({ previous: [], glossary: {} });
      expect(units.map((u) => u.en)).toEqual(Array(4).fill('Yes'));
      expect(calls).toBe(2);
    } finally { globalThis.fetch = realFetch; }
  }
}, 30_000);
test('one omitted ID and one invalid merge never discard the other translations', async () => {
  const realFetch = globalThis.fetch, logs: string[] = [];
  let calls = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    calls++;
    const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number }[] };
    const [a, , c, d] = items;
    const reply = [{ id: a!.id, en: 'One', same_as: null }, { id: c!.id, en: 'Three', same_as: null }, { id: d!.id, en: 'Four', same_as: 999 }, { id: c!.id, en: 'dup', same_as: null }];
    return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: reply.map((r) => ({ ...r, kind: 'speech' })) }) } }] } }));
  }) as typeof fetch;
  try {
    const { env, img, patches } = fixture();
    env.log = (m) => logs.push(m);
    const units = await (await analyzeImage(env, img)).translate({ previous: [], glossary: {} });
    expect(units.map((u) => u.en).sort()).toEqual(['Four', 'One', 'Three']);
    expect(patches).toHaveLength(3); expect(calls).toBe(2);
    const defective = logs.find((m) => m.startsWith('translation reply still defective'))!;
    for (const defect of ['duplicate #3', 'omitted #2', 'same_as #4->#999']) expect(defective).toContain(defect);
  } finally { globalThis.fetch = realFetch; }
});
test('an omitted ID is recovered by the existing bounded second request', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number }[] };
    return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: (++calls === 1 ? items.slice(0, 1) : items).map((p) => ({ id: p.id, kind: 'speech', en: 'Yes' })) }) } }] } }));
  }) as typeof fetch;
  try {
    const { env, img } = fixture();
    expect(await (await analyzeImage(env, img)).translate({ previous: [], glossary: {} })).toHaveLength(4);
    expect(calls).toBe(2);
  } finally { globalThis.fetch = realFetch; }
});
test('a second reply with only the corrected item keeps the good items of the first', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number }[] }, first = ++calls === 1;
    return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: (first ? items.slice(0, 3) : items.slice(3)).map((p) => ({ id: p.id, kind: 'speech', en: `${first ? 'First' : 'Second'} ${p.id}`, same_as: null })) }) } }] } }));
  }) as typeof fetch;
  try {
    const { env, img } = fixture(), units = await (await analyzeImage(env, img)).translate({ previous: [], glossary: {} });
    expect(units.map((u) => u.en).sort()).toEqual(['First 1', 'First 2', 'First 3', 'Second 4']);
    expect(calls).toBe(2);
  } finally { globalThis.fetch = realFetch; }
});
// Gemini 3.1 Flash Lite on 7 items answered 8: it split item 1 in two and numbered everything after it one higher, so every balloon got its neighbour's line.
const shifted = (items: { id: number }[]) => items.flatMap((p, i) => i ? [{ id: p.id + 1, kind: 'speech', en: `Line ${i + 1}`, same_as: null }] : [{ id: p.id, kind: 'speech', en: 'Line 1', same_as: null }, { id: p.id + 1, kind: 'speech', en: 'Line 1 again', same_as: null }]);
test('a reply with an id the request never had is retried, and a shifted retry fails the window before any erase', async () => {
  const realFetch = globalThis.fetch, logs: string[] = [];
  let calls = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    calls++;
    const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number }[] };
    return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: shifted(items) }) } }] } }));
  }) as typeof fetch;
  try {
    const { env, img, patches } = fixture();
    env.log = (m) => logs.push(m);
    await expect((await analyzeImage(env, img)).translate({ previous: [], glossary: {} })).rejects.toThrow('does not match the page (unknown #5');
    expect(calls).toBe(2); expect(patches).toHaveLength(0);
    expect(logs.some((m) => m.startsWith('translation reply defective (unknown #5'))).toBe(true);
  } finally { globalThis.fetch = realFetch; }
});
test('an unknown id is a shift whatever its en holds: a retry with a malformed extra item still fails the window', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    calls++;
    const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number }[] };
    return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: [...items.map((p, i) => ({ id: p.id, kind: 'speech', en: `Line ${i + 1}`, same_as: null })), { id: 99, kind: 'speech', en: null, same_as: null }] }) } }] } }));
  }) as typeof fetch;
  try {
    const { env, img, patches } = fixture();
    await expect((await analyzeImage(env, img)).translate({ previous: [], glossary: {} })).rejects.toThrow('does not match the page (unknown #99');
    expect(calls).toBe(2); expect(patches).toHaveLength(0);
  } finally { globalThis.fetch = realFetch; }
});
test('a shifted first reply is recovered when the second one answers the ids asked', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number }[] };
    return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: ++calls === 1 ? shifted(items) : items.map((p, i) => ({ id: p.id, kind: 'speech', en: `Line ${i + 1}`, same_as: null })) }) } }] } }));
  }) as typeof fetch;
  try {
    const { env, img } = fixture();
    expect((await (await analyzeImage(env, img)).translate({ previous: [], glossary: {} })).map((u) => u.en)).toEqual(['Line 1', 'Line 2', 'Line 3', 'Line 4']);
    expect(calls).toBe(2);
  } finally { globalThis.fetch = realFetch; }
});
test('a free edge stamp still stays out of the translation selection', async () => {
  const { env, img } = fixture();
  env.detect = async () => ({ labels: [2], scores: [.95], boxes: [10, 100, 35, 250] });
  const a = await analyzeImage(env, { ...img, height: 2400, data: new Uint8ClampedArray(img.width * 2400 * 4).fill(255) });
  expect(a.sources).toEqual([]);
});
test('validated gray caption bounds reach Unit.area instead of expanded OCR bounds', async () => {
  const width = 360, height = 360, data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const v = x >= 100 && x < 240 && y >= 50 && y < 300 ? 221 : 65 + (x * 7 + y * 13) % 70;
    const p = (y * width + x) * 4; data[p] = data[p + 1] = data[p + 2] = v;
  }
  for (const y of [85, 125, 165, 205]) for (let yy = y; yy < y + 20; yy++) for (let x = 155; x < 175; x++) {
    const p = (yy * width + x) * 4; data[p] = data[p + 1] = data[p + 2] = 0;
  }
  const { env } = fixture(), realFetch = globalThis.fetch;
  env.detect = async () => ({ labels: [2], boxes: [150, 80, 180, 230], scores: [.99] });
  env.ocr = async (_img, lang) => ({ text: lang === 'auto' ? 'japanese\n写真です' : '写真です', ruby: [] });
  globalThis.fetch = asFetch(async () => new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: [{ id: 1, kind: 'narration', en: 'The office sent a photograph yesterday.' }] }) } }] } })));
  try {
    const units = await (await analyzeImage(env, { data, width, height })).translate({ previous: [], glossary: {} });
    expect(units).toHaveLength(1);
    const a = units[0]!.area;
    expect(a.x1).toBeGreaterThanOrEqual(100); expect(a.x2).toBeLessThanOrEqual(240);
    expect(a.y1).toBeGreaterThanOrEqual(50); expect(a.y2).toBeLessThanOrEqual(300);
    expect(a.x2 - a.x1).toBeGreaterThan(30);
  } finally { globalThis.fetch = realFetch; }
});
test('credit stamps are dropped but dialogue that merely looks like one is kept', () => {
  for (const s of ['https://site.example/x', 'www.mangasite.com', 'MANGASITE.COM', 'Lee antes en nuestro sitio', 'Translation: Foo Scans', 'Traducción: @grupo', 'link en tu navegador']) expect(isCredit(s)).toBe(true);
  for (const s of ['Ya basta.Me voy', 'Es de mejor calidad', 'Traducción: la verdad', 'Mira.To', 'Discord is down', 'Best quality ever']) expect(isCredit(s)).toBe(false);
});
test('two boxes of one bubble that read the same line stay two parts, never merged by their text', async () => {
  const { env, img } = fixture();
  env.detect = async () => ({ labels: [0, 1, 1], scores: [.95, .95, .95], boxes: [20, 100, 200, 300, 40, 120, 100, 150, 40, 220, 100, 250] });
  env.ocr = async (_i, lang) => ({ text: lang === 'auto' ? 'korean\n아니야!' : '아니야!', ruby: [] });
  expect((await analyzeImage(env, img)).sources).toEqual(['아니야!', '아니야!']);
});
test('a same_as chain C→B→A joins all three boxes and leaves none unerased', async () => {
  const realFetch = globalThis.fetch, width = 720, height = 720, data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (const y of [100, 150, 200]) for (let yy = y + 8; yy < y + 22; yy++) for (let x = 140; x < 260; x++) { const p = (yy * width + x) * 4; data[p] = data[p + 1] = data[p + 2] = 0; }
  const { env, patches } = fixture();
  env.detect = async () => ({ labels: [2, 2, 2], scores: [.95, .95, .95], boxes: [130, 100, 270, 130, 130, 150, 270, 180, 130, 200, 270, 230] });
  globalThis.fetch = asFetch(async () => new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: [
    { id: 1, kind: 'narration', en: 'All three lines.', same_as: null }, { id: 2, kind: 'narration', en: '', same_as: 1 }, { id: 3, kind: 'narration', en: '', same_as: 2 }] }) } }] } })));
  try {
    const a = await analyzeImage(env, { data, width, height });
    expect(a.sources).toHaveLength(3);
    const units = await a.translate({ previous: [], glossary: {} });
    expect(units).toHaveLength(1);
    expect(units[0]!.box.y1).toBeLessThanOrEqual(110); expect(units[0]!.box.y2).toBeGreaterThanOrEqual(220);
    expect(patches).toHaveLength(1);
  } finally { globalThis.fetch = realFetch; }
});
