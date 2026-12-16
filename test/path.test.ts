import { expect, test } from "bun:test";
import { customEndpoint, DEFAULTS, fallbackList, modelLabel, normalize, OPENROUTER_FREE, PROVIDER_IDS, tryOrder } from "../src/settings";

const set = (provider: string, fallback: boolean, keys: Record<string, string>, extra: object = {}, models: Record<string, string> = {}) =>
  normalize({ provider, fallback, providers: Object.fromEntries(Object.entries(keys).map(([id, key]) => [id, { key, model: models[id] }])), ...extra });

test("normalize: settings saved before the list existed get PROVIDER_IDS order, all enabled; junk is dropped and new providers go last", () => {
  const old = normalize({ provider: "openrouter", fallback: true, providers: {} });
  expect(old.fallbackOrder).toEqual(PROVIDER_IDS.filter((id) => id !== "openrouter"));
  expect(old.fallbackOff).toEqual([]);
  expect(normalize(old)).toEqual(old);
  const odd = normalize({ provider: "claude", fallbackOrder: ["gemini", "nope", "claude", "gemini", "opencode"], fallbackOff: ["clinepass", "nope"] });
  expect(odd.fallbackOrder).toEqual(["gemini", "opencode", "clinepass", "openrouter", "custom"]); // the default is out of the list, the missing ones follow
  expect(odd.fallbackOff).toEqual(["clinepass"]);
  expect(fallbackList({ ...DEFAULTS, provider: "gemini" })).not.toContain("gemini"); // a list saved for another default is made whole on read
});

test("tryOrder: default first, then the enabled set-up ones in the user's order; fallback off is the default alone", () => {
  const keys = { openrouter: "o", claude: "c", gemini: "g", clinepass: "p" };
  const s = set("openrouter", true, keys, { fallbackOrder: ["gemini", "clinepass", "claude"], fallbackOff: ["clinepass"] });
  expect(tryOrder(s)).toEqual(["openrouter", "gemini", "claude"]); // clinepass is switched off, opencode/custom are not set up
  expect(tryOrder({ ...s, fallback: false })).toEqual(["openrouter"]);
  expect(tryOrder(set("opencode", false, { gemini: "g" }))).toEqual([]); // an unset default runs nothing
  expect(tryOrder(set("opencode", true, { gemini: "g" }))).toEqual(["gemini"]); // the next one takes over
  const custom = (url: string, model: string, key = "") => normalize({ provider: "custom", fallback: false, providers: { custom: { key, model, url } } });
  expect(tryOrder(custom("http://localhost:11434/v1", ""))).toEqual([]); // no model
  expect(tryOrder(custom("", "llama3"))).toEqual([]); // no address
  expect(tryOrder(custom("http://localhost:11434/v1", "llama3"))).toEqual(["custom"]); // a local server needs no key
  const asFallback = (url: string) => normalize({ provider: "gemini", fallback: true, fallbackOrder: ["custom"], providers: { gemini: { key: "g" }, custom: { model: "llama3", url } } });
  expect(tryOrder(asFallback(""))).toEqual(["gemini"]); // custom as a fallback without an address is skipped
  expect(tryOrder(asFallback("http://localhost:11434/v1"))).toEqual(["gemini", "custom"]);
});

test("normalize keeps the custom server address only for the custom provider and trims it", () => {
  const s = normalize({ providers: { custom: { key: " ", model: " llama3 ", url: "  http://localhost:11434/v1  " }, openrouter: { key: "o", model: "m", url: "http://other.test/v1" } } });
  expect(s.providers.custom).toEqual({ key: "", model: "llama3", url: "http://localhost:11434/v1" });
  expect(s.providers.openrouter).toEqual({ key: "o", model: "m" }); // not the custom provider: a stray url is dropped
  expect(normalize(s)).toEqual(s);
});

test("customEndpoint: a base URL gets /chat/completions, a full one is kept with its query, and only http(s) addresses count", () => {
  expect(customEndpoint("http://localhost:11434/v1")).toBe("http://localhost:11434/v1/chat/completions");
  expect(customEndpoint(" http://localhost:11434/v1/ ")).toBe("http://localhost:11434/v1/chat/completions");
  expect(customEndpoint("https://example.test/v1/chat/completions")).toBe("https://example.test/v1/chat/completions");
  expect(customEndpoint("https://example.test/openai/chat/completions?api-version=2024-10-21")).toBe("https://example.test/openai/chat/completions?api-version=2024-10-21");
  expect(customEndpoint("https://example.test/v1?key=a")).toBe("https://example.test/v1/chat/completions?key=a");
  for (const bad of ["", "localhost:11434/v1", "ftp://example.test/v1", "not a url"]) expect(customEndpoint(bad)).toBeUndefined();
  expect(tryOrder(normalize({ provider: "custom", fallback: false, providers: { custom: { model: "llama3", url: "localhost:11434" } } }))).toEqual([]); // not an http(s) address: not set up
});

test("modelLabel: the menu label without its note, a custom id as typed, OpenRouter Free as 3 models", () => {
  expect(modelLabel(set("gemini", false, { gemini: "g" }), "gemini")).toBe("Gemini 3.1 Flash-Lite");
  expect(modelLabel(set("gemini", false, { gemini: "g" }, {}, { gemini: "gemini-9-custom" }), "gemini")).toBe("gemini-9-custom");
  expect(modelLabel(set("openrouter", false, { openrouter: "o" }, {}, { openrouter: OPENROUTER_FREE }), "openrouter")).toBe("Free (3 models)");
});
