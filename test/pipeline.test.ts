import { expect, test } from "bun:test";
import { analyzeImage, type Context, type Env, type Img, type Settings } from "../src/pipeline";

const settings: Settings = { orKey: "test", clineKey: "test", reader: "bad,fallback", translator: "test" };
const response = (body: object) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const image = (busy = false): Img => {
  const width = 720, height = 600, data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4, v = busy ? (x * 17 + y * 31) % 256 : 255;
    data[i] = data[i + 1] = data[i + 2] = v; data[i + 3] = 255;
  }
  if (!busy) for (let y = 110; y < 150; y++) for (let x = 110; x < 230; x++) {
    const i = (y * width + x) * 4; data[i] = data[i + 1] = data[i + 2] = 0;
  }
  return { data, width, height };
};

// One observable-path check for provider fallback, chat layout/context, glossary filtering,
// credit skipping, padding, and leaving sound effects in the original artwork.
test("pipeline issue fixes", async () => {
  const realFetch = globalThis.fetch;
  let read: object, translated: object, models: string[] = [], translations = 0;
  globalThis.fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(input).includes("openrouter")) {
      models.push(body.model);
      if (body.model === "bad") return response({ error: { code: 400, message: "unavailable" } });
      return response({ choices: [{ message: { content: JSON.stringify(read) } }] });
    }
    translations++;
    return response({ data: { choices: [{ message: { content: JSON.stringify(translated) } }] } });
  };

  try {
    const ctx: Context = { previous: [], glossary: {} };
    const env: Env = {
      settings,
      log() {},
      jpeg: async () => "AA==",
      detect: async () => ({ labels: [2], boxes: [100, 100, 240, 160], scores: [0.9] }),
    };
    read = { items: [{ id: 1, kind: "chat", src: "USER: hola\nUSER2: adiós" }], unmarked: [] };
    translated = { items: [{ id: 1, en: "USER: hello USER2: bye", same_as: null }], glossary_add: { INCOMPETENTE: "not a character" } };
    const units = await (await analyzeImage(env, image()))(ctx);
    expect(models).toEqual(["bad", "fallback"]);
    expect(units).toHaveLength(1);
    expect(units[0]).toMatchObject({ chat: true, en: "USER: hello\nUSER2: bye", box: { x1: 92 } });
    expect(ctx.previous[0]?.en).toBe("USER: hello\nUSER2: bye");
    expect(ctx.glossary).toEqual({});

    models = []; translations = 0;
    read = { items: [{ id: 1, kind: "sign", src: "Translation: Example\nwww.example.com" }], unmarked: [] };
    translated = { items: [], glossary_add: {} };
    expect(await (await analyzeImage(env, image()))({ previous: [], glossary: {} })).toEqual([]);
    expect(translations).toBe(0);

    read = { items: [{ id: 1, kind: "sfx", src: "툭!" }], unmarked: [{ bbox_2d: [100, 100, 200, 200], kind: "sfx", src: "탁" }] };
    translated = { items: [{ id: 1, en: "Tap!", same_as: null }], glossary_add: {} };
    expect(await (await analyzeImage(env, image(true)))({ previous: [], glossary: {} })).toEqual([]);
    expect(translations).toBe(0);

    read = { items: [{ id: 1, kind: "speech", src: "안녕" }], unmarked: [{ bbox_2d: [100, 100, 200, 200], kind: "sfx", src: "탁" }] };
    translated = { items: [{ id: 1, en: "Hello", same_as: null }], glossary_add: {} };
    const speech = await (await analyzeImage(env, image()))({ previous: [], glossary: {} });
    expect(speech.map((u) => [u.kind, u.en])).toEqual([["speech", "Hello"]]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
