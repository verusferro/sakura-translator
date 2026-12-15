import { expect, test } from "bun:test";
if (!("browser" in globalThis)) Object.assign(globalThis, { browser: { storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } } } });
import "fake-indexeddb/auto"; // chatgpt.ts reads its sign-in state from IndexedDB
import { usable } from "../src/providers";
import { DEFAULTS, fallbackList, modelLabel, modelTag, normalize, OPENROUTER_FREE, PROVIDER_IDS, tryOrder } from "../src/settings";

const set = (provider: string, fallback: boolean, keys: Record<string, string>, extra: object = {}, models: Record<string, string> = {}) =>
  normalize({ provider, fallback, providers: Object.fromEntries(Object.entries(keys).map(([id, key]) => [id, { key, model: models[id] }])), ...extra });

test("normalize: settings saved before the list existed get PROVIDER_IDS order, all enabled; junk is dropped and new providers go last", () => {
  const old = normalize({ provider: "openrouter", fallback: true, providers: {} });
  expect(old.fallbackOrder).toEqual(PROVIDER_IDS.filter((id) => id !== "openrouter"));
  expect(old.fallbackOff).toEqual([]);
  expect(normalize(old)).toEqual(old);
  const odd = normalize({ provider: "claude", fallbackOrder: ["gemini", "nope", "claude", "gemini", "chatgpt"], fallbackOff: ["runinfra", "nope"] });
  expect(odd.fallbackOrder).toEqual(["gemini", "chatgpt", "clinepass", "opencode", "openrouter", "runinfra"]); // the default is out of the list, the missing ones follow
  expect(odd.fallbackOff).toEqual(["runinfra"]);
  expect(fallbackList({ ...DEFAULTS, provider: "gemini" })).not.toContain("gemini"); // a list saved for another default is made whole on read
});

test("tryOrder/usable: default first, then the enabled set-up ones in the user's order; fallback off is the default alone", async () => {
  const keys = { openrouter: "o", claude: "c", gemini: "g", runinfra: "r" };
  const s = set("openrouter", true, keys, { fallbackOrder: ["gemini", "runinfra", "claude"], fallbackOff: ["runinfra"] });
  expect(tryOrder(s, false)).toEqual(["openrouter", "gemini", "claude"]); // runinfra is switched off, chatgpt/clinepass are not set up
  expect(tryOrder(s, true)).toEqual(["openrouter", "gemini", "claude", "chatgpt"]); // a provider missing from the saved order sits last
  expect(await usable({ ...s, fallback: false })).toEqual(["openrouter"]);
  expect(await usable(s)).toEqual(["openrouter", "gemini", "claude"]);
  expect(tryOrder(set("runinfra", false, { gemini: "g" }), true)).toEqual([]); // an unset default runs nothing
  expect(tryOrder(set("runinfra", true, { gemini: "g" }), false)).toEqual(["gemini"]); // the next one takes over
});

test("modelTag follows the effective list: order and switches change it, a switched-off provider's model and keys do not", () => {
  const keys = { openrouter: "o", claude: "c", gemini: "g" };
  const base = set("openrouter", true, keys, { fallbackOrder: ["gemini", "claude"] });
  expect(modelTag(base)).toBe(modelTag(set("openrouter", true, { ...keys, gemini: "other-key" }, { fallbackOrder: ["gemini", "claude"] })));
  expect(modelTag(base)).not.toBe(modelTag(set("openrouter", true, keys, { fallbackOrder: ["claude", "gemini"] })));
  const off = set("openrouter", true, keys, { fallbackOrder: ["gemini", "claude"], fallbackOff: ["gemini"] });
  expect(modelTag(off)).not.toBe(modelTag(base));
  expect(modelTag(off)).toBe(modelTag(set("openrouter", true, { ...keys, gemini: "g" }, { fallbackOrder: ["gemini", "claude"], fallbackOff: ["gemini"] }, { gemini: "other-model" })));
  expect(modelTag({ ...off, fallback: false })).toBe(JSON.stringify(["openrouter", off.providers.openrouter.model, false])); // no fallback: no list in the key
  // the shipped default order keeps the cache key of settings saved before the list existed
  const legacy = normalize({ provider: "openrouter", fallback: true, providers: {} });
  expect(modelTag(legacy)).toBe(JSON.stringify(["openrouter", legacy.providers.openrouter.model, true, ...PROVIDER_IDS.filter((id) => id !== "openrouter").map((id) => [id, legacy.providers[id].model])]));
});

test("modelLabel: the menu label without its note, a custom id as typed, OpenRouter Free as 3 models", () => {
  expect(modelLabel(set("gemini", false, { gemini: "g" }), "gemini")).toBe("Gemini 3.1 Flash-Lite");
  expect(modelLabel(set("gemini", false, { gemini: "g" }, {}, { gemini: "gemini-9-custom" }), "gemini")).toBe("gemini-9-custom");
  expect(modelLabel(set("openrouter", false, { openrouter: "o" }, {}, { openrouter: OPENROUTER_FREE }), "openrouter")).toBe("Free (3 models)");
});
