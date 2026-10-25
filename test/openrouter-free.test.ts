import { expect, test } from "bun:test";
import { complete, ping, provider, ProviderError } from "../src/providers";
import { DEFAULTS, FREE_MODELS, modelTag, normalize, OPENROUTER_FREE, PROVIDERS, type Settings } from "../src/settings";

const free = (extra: Partial<Settings> = {}): Settings => normalize({ provider: "openrouter", fallback: false, providers: { openrouter: { key: "fixture-or", model: OPENROUTER_FREE } }, ...extra });
const REPLY = JSON.stringify({ items: [{ id: 1, kind: "speech", en: "Whoa. That was close." }], glossary_add: {} });
const sse = (...events: object[]) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
const withFetch = async <T>(fetcher: (url: string, body: Record<string, unknown>) => Response, run: () => Promise<T>): Promise<T> => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url, init) => fetcher(String(url), JSON.parse(String(init?.body)))) as typeof fetch;
  try { return await run(); } finally { globalThis.fetch = real; }
};

test("the Free menu entry is one stored value; it survives normalize and every listed model is $0", () => {
  expect(PROVIDERS.openrouter.models.at(-1)).toEqual([OPENROUTER_FREE, expect.stringContaining("Free")]);
  expect(DEFAULTS.providers.openrouter.model).toBe(PROVIDERS.openrouter.model); // not the default
  const s = free();
  expect(s.providers.openrouter.model).toBe(OPENROUTER_FREE);
  expect(normalize(s)).toEqual(s);
  expect(FREE_MODELS).toHaveLength(3);
  for (const m of FREE_MODELS) expect(m.endsWith(":free")).toBe(true); // OpenRouter bills a fallback to a paid model at its own price
  expect(new Set(FREE_MODELS).size).toBe(3);
});

test("the cache key expands Free to its model list, so editing the list changes it, and leaves other models' keys alone", () => {
  const tag = modelTag(free());
  for (const m of FREE_MODELS) expect(tag).toContain(m);
  expect(tag).not.toContain(`"${OPENROUTER_FREE}"`);
  expect(tag).not.toContain("fixture-or");
  expect(modelTag(free({ fallback: true }))).toContain(FREE_MODELS[0]);
  const paid = normalize({ provider: "openrouter", fallback: false, providers: { openrouter: { key: "k" } } });
  expect(modelTag(paid)).toBe(JSON.stringify(["openrouter", PROVIDERS.openrouter.model, false])); // unchanged format: no cache invalidated
  expect(modelTag(paid)).not.toBe(tag);
});

test("Free sends one request: the fallback list, the primary as model, reasoning off, no provider pin, streamed", async () => {
  const calls: { url: string; body: Record<string, unknown>; auth: string | null }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)), auth: new Headers(init?.headers).get("Authorization") });
    return sse({ choices: [{ delta: { content: REPLY } }] }, { choices: [{ delta: {}, finish_reason: "stop" }], model: FREE_MODELS[1] });
  }) as typeof fetch;
  try {
    const out = await complete(free(), "translate", "ふい", JSON.parse);
    expect(out.items[0].en).toBe("Whoa. That was close.");
  } finally { globalThis.fetch = real; }
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
  expect(calls[0]!.auth).toBe("Bearer fixture-or");
  const b = calls[0]!.body;
  expect(b.model).toBe(FREE_MODELS[0]);
  expect(b.models).toEqual([...FREE_MODELS]);
  expect(b.reasoning).toEqual({ enabled: false });
  expect(b.provider).toBeUndefined(); // the 1017 host preference must not leak onto the free models
  expect(b.temperature).toBe(0);
  expect(b.stream).toBe(true);
  expect(b.max_tokens).toBeUndefined();
});

test("a paid OpenRouter model is untouched: its own id, effort none, no fallback list", async () => {
  const calls: Record<string, unknown>[] = [];
  const s = normalize({ provider: "openrouter", fallback: false, providers: { openrouter: { key: "k", model: "anthropic/claude-haiku-5.5" } } });
  await withFetch((_u, body) => { calls.push(body); return sse({ choices: [{ delta: { content: REPLY } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }); }, () => complete(s, "t", "u", JSON.parse));
  expect(calls).toHaveLength(1);
  expect(calls[0]!.model).toBe("anthropic/claude-haiku-5.5");
  expect(calls[0]!.models).toBeUndefined();
  expect(calls[0]!.reasoning).toEqual({ effort: "none" });
});

test("a free 429 (HTTP, or an error event inside a 200 stream) becomes the free-limit message with kind limit; other errors keep theirs", async () => {
  const cfg = free().providers.openrouter;
  const rejects = async (fetcher: (url: string, body: Record<string, unknown>) => Response, opts = {}) =>
    withFetch(fetcher, () => provider("openrouter", cfg).chat("s", "u", opts).then(() => { throw new Error("should have failed"); }, (e: unknown) => e as ProviderError));

  const http = await rejects(() => new Response(JSON.stringify({ error: { code: 429, message: "Provider returned error", metadata: { raw: "nvidia/nemotron-3-ultra-550b-a55b:free is temporarily rate-limited upstream" } } }), { status: 429 }));
  expect(http).toBeInstanceOf(ProviderError);
  expect(http.kind).toBe("limit");
  expect(http.status).toBe(429);
  expect(http.message).toContain("OpenRouter free limit reached");
  expect(http.message).toContain("50 a day");
  expect(http.message).toContain("HTTP 429");

  const mid = await rejects(() => sse({ error: { code: 429, message: "xingchen is temporarily rate-limited upstream" }, choices: [{ delta: { content: "" }, finish_reason: "error" }] }), { onText: () => {} });
  expect(mid.kind).toBe("limit");
  expect(mid.message).toContain("OpenRouter free limit reached");

  const credit = await rejects(() => new Response(JSON.stringify({ error: { message: "Insufficient credits" } }), { status: 402 }));
  expect(credit.kind).toBe("limit");
  expect(credit.message).not.toContain("free limit reached"); // a 402 is the account balance, not the free quota

  const down = await rejects(() => new Response(JSON.stringify({ error: { message: "Provider returned error" } }), { status: 502 }));
  expect(down.kind).toBe("transient");
  expect(down.message).not.toContain("free limit reached");

  const paid = await withFetch(() => new Response(JSON.stringify({ error: { message: "rate limit" } }), { status: 429 }), () =>
    provider("openrouter", { key: "k", model: "anthropic/claude-haiku-5.5" }).chat("s", "u").then(() => { throw new Error("should have failed"); }, (e: unknown) => e as ProviderError));
  expect(paid.message).not.toContain("free limit reached"); // only the Free entry is rewritten
});

test("the options Test button works with Free and surfaces the free-limit message", async () => {
  const s = free();
  const ok = await withFetch((_u, body) => { expect(body.stream).toBeUndefined(); expect(body.models).toEqual([...FREE_MODELS]); return Response.json({ choices: [{ message: { content: "Hello" } }] }); }, () => ping(s, "openrouter"));
  expect(ok.text).toBe("Hello");
  await expect(withFetch(() => new Response("{}", { status: 429 }), () => ping(s, "openrouter"))).rejects.toThrow(/free limit reached/);
});

// last: the step-down is remembered per process
test("a free model that refuses the reasoning field steps down to the bare list, once", async () => {
  const bodies: Record<string, unknown>[] = [];
  const refuse = (_u: string, body: Record<string, unknown>) => {
    bodies.push(body);
    return body.reasoning ? new Response(JSON.stringify({ error: { message: "reasoning is not supported for this model" } }), { status: 400 }) : sse({ choices: [{ delta: { content: REPLY } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] });
  };
  await withFetch(refuse, () => complete(free(), "t", "u", JSON.parse));
  expect(bodies.map((b) => b.reasoning)).toEqual([{ enabled: false }, undefined]);
  expect(bodies[1]!.models).toEqual([...FREE_MODELS]); // the fallback list survives the step-down
  await withFetch(refuse, () => complete(free(), "t", "u", JSON.parse));
  expect(bodies).toHaveLength(3); // remembered: the third request goes straight to the field-less form
});
