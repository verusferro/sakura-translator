import { expect, test } from "bun:test";
import "fake-indexeddb/auto";
import { complete } from "../src/providers";
import { DEFAULTS, type Settings } from "../src/settings";

if (!("browser" in globalThis)) Object.assign(globalThis, { browser: { storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } } } }); // chatgpt.ts reads it while checking sign-in

const settings: Settings = { ...DEFAULTS, provider: "clinepass", fallback: false, providers: { ...DEFAULTS.providers, clinepass: { ...DEFAULTS.providers.clinepass, key: "k" } } };

async function bodyOf(temperature?: number) {
  const real = globalThis.fetch, bodies: { temperature?: number }[] = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init!.body)));
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try { expect(await complete(settings, "system", "user", (t) => t, undefined, temperature)).toBe("ok"); } finally { globalThis.fetch = real; }
  return bodies;
}

test("a translation request asks with temperature 0 unless the caller gives one", async () => {
  expect((await bodyOf()).map((b) => b.temperature)).toEqual([0]);
  expect((await bodyOf(0.7)).map((b) => b.temperature)).toEqual([0.7]);
});
