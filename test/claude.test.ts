import { afterEach, beforeAll, expect, test } from "bun:test";
import "fake-indexeddb/auto";
import { logout } from "../src/chatgpt";
import { complete, FIRST_TEXT, ping, provider, STREAM_GAP, usable, type Kind, type ProviderError } from "../src/providers";
import { DEFAULTS, modelTag, normalize, PROVIDER_IDS, PROVIDERS, type ProviderId, type Settings } from "../src/settings";
import { asFetch } from "./fetch-mock";

// No live request was made (no key available): the bodies below follow the shapes in the Messages API streaming and errors docs.
if (!("browser" in globalThis)) Object.assign(globalThis, { browser: { storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } } } }); // chatgpt.ts reads it while checking sign-in

beforeAll(async () => {
  // another test file may leave a ChatGPT sign-in in the shared IndexedDB; it would be tried first and call api.openai.com
  const realFetch = globalThis.fetch;
  globalThis.fetch = asFetch(() => Promise.reject(new Error("offline")));
  try { await logout(); } finally { globalThis.fetch = realFetch; }
});

const config = (provider: ProviderId, keys: Partial<Record<ProviderId, string>>, fallback = false): Settings => ({
  ...DEFAULTS, provider, fallback,
  providers: Object.fromEntries(PROVIDER_IDS.map((id) => [id, { key: keys[id] ?? "", model: PROVIDERS[id].model }])) as Settings["providers"],
});
const claudeOnly = config("claude", { claude: "sk-ant-test" });
const ask = (s: Settings) => complete(s, "system prompt", "user text", (t) => t);

type Call = { host: string; headers: Record<string, string>; body: Record<string, any> };
const realFetch = globalThis.fetch, realTimeout = globalThis.setTimeout;
afterEach(() => { globalThis.fetch = realFetch; globalThis.setTimeout = realTimeout; });
/** Routes by host. Backoff and hedge delays are instant; the 60 s request limit and the silence limits are real. */
function network(routes: Record<string, (call: Call) => Response>): Call[] {
  const calls: Call[] = [];
  globalThis.setTimeout = ((fn: () => void, ms?: number) => realTimeout(fn, (ms ?? 0) >= 60_000 || ms === STREAM_GAP || ms === FIRST_TEXT ? ms : 0)) as typeof setTimeout;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const call = { host: u.host, headers: init!.headers as Record<string, string>, body: JSON.parse(String(init!.body)) };
    calls.push(call);
    const route = routes[u.host];
    if (!route) throw new Error(`unexpected request to ${u.host}`);
    return route(call);
  }) as typeof fetch;
  return calls;
}

const enc = (events: [string, object][]) => events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");
const sse = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
const delta = (text: string): [string, object] => ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }];
/** The documented event flow, with a ping and an (omitted) thinking block in front of the text. */
const stream = (texts: string[], stop = "end_turn"): string => enc([
  ["message_start", { type: "message_start", message: { id: "msg_01", type: "message", role: "assistant", content: [], model: "claude-haiku-5-5", stop_reason: null, stop_sequence: null, usage: { input_tokens: 25, output_tokens: 1 } } }],
  ["ping", { type: "ping" }],
  ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "" } }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "EqQB" } }],
  ["content_block_stop", { type: "content_block_stop", index: 0 }],
  ["content_block_start", { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }],
  ...texts.map(delta),
  ["content_block_stop", { type: "content_block_stop", index: 1 }],
  ["message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 15 } }],
  ["message_stop", { type: "message_stop" }],
]);
const failure = (status: number, type: string, message: string) => new Response(JSON.stringify({ type: "error", error: { type, message }, request_id: "req_011" }), { status });
const openrouterOk = () => new Response(JSON.stringify({ choices: [{ message: { content: "OpenRouter says hi" } }] }), { headers: { "content-type": "application/json" } });
/** One call straight to the provider (no retry or fallback) → what it threw. */
const failed = async (s: Settings, id: ProviderId = "claude") => provider(id, s.providers[id]).chat("s", "u", { onText() {} }).then(() => undefined, (e: ProviderError) => e);

test("Claude defaults: Haiku 5.5 then Sonnet 5.5, empty key, ordered before pay-per-token providers, saved key and model survive normalize", async () => {
  expect(PROVIDER_IDS.indexOf("claude")).toBe(PROVIDER_IDS.indexOf("clinepass") + 1);
  expect(PROVIDER_IDS.indexOf("claude")).toBeLessThan(PROVIDER_IDS.indexOf("openrouter"));
  expect(PROVIDERS.claude).toMatchObject({ label: "Claude (API key; Max plans include monthly API credits)", model: "claude-haiku-5-5", keyUrl: "https://platform.claude.com/settings/keys" });
  expect(PROVIDERS.claude.models.map(([id]) => id)).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5"]);
  expect(DEFAULTS.providers.claude).toEqual({ key: "", model: "claude-haiku-5-5" });
  expect(DEFAULTS.provider).not.toBe("claude");
  const s = normalize({ provider: "claude", fallback: false, providers: { claude: { key: " sk-ant-x ", model: "claude-sonnet-5-5" } } });
  expect(s.provider).toBe("claude");
  expect(s.providers.claude).toEqual({ key: "sk-ant-x", model: "claude-sonnet-5-5" });
  expect(normalize(s)).toEqual(s);
  expect(normalize({ providers: { claude: { key: "k" } } }).providers.claude.model).toBe("claude-haiku-5-5");
  expect(await usable(s)).toEqual(["claude"]);
  expect(modelTag(s)).toContain("claude-sonnet-5-5");
  expect(modelTag(s)).not.toContain("sk-ant-x");
});

test("Claude request: Messages API url and headers, top-level system, streaming, thinking off, no sampling parameters", async () => {
  const calls = network({ "api.anthropic.com": () => sse(stream(["{\"items\":", "[]}"])) });
  const out = await complete(claudeOnly, "system prompt", "user text", JSON.parse);
  expect(out).toEqual({ items: [] });
  expect(calls).toHaveLength(1);
  const { headers, body } = calls[0]!;
  expect(headers).toMatchObject({ "x-api-key": "sk-ant-test", "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true", "Content-Type": "application/json", Accept: "text/event-stream" });
  expect(headers.Authorization).toBeUndefined();
  expect(body).toMatchObject({ model: "claude-haiku-5-5", system: "system prompt", messages: [{ role: "user", content: "user text" }], stream: true, thinking: { type: "disabled" } });
  expect(body.max_tokens).toBeGreaterThanOrEqual(4096);
  expect(body.temperature).toBeUndefined(); // Haiku/Sonnet/Opus 5.5 answer 400 to a non-default temperature
  expect("top_p" in body || "top_k" in body).toBe(false);
});

test("Claude Test button: one non-streamed request, text blocks joined", async () => {
  const calls = network({ "api.anthropic.com": () => Response.json({ id: "msg_01", type: "message", role: "assistant", content: [{ type: "thinking", thinking: "", signature: "x" }, { type: "text", text: " Hello" }, { type: "text", text: " there. " }], stop_reason: "end_turn", usage: {} }) });
  expect((await ping(claudeOnly, "claude")).text).toBe("Hello there.");
  expect(calls[0]!.body.stream).toBeUndefined();
  expect(calls[0]!.headers.Accept).toBeUndefined();
  expect(calls[0]!.body.thinking).toEqual({ type: "disabled" });
});

test("Claude stream: text deltas across events and chunk boundaries are joined; ping, thinking and unknown events are ignored", async () => {
  const body = stream(["Hel", "lo ", "wor", "ld"]).replace("event: ping", "event: future_event").replace('"type":"ping"', '"type":"future_event"');
  network({ "api.anthropic.com": () => new Response(new ReadableStream({ start(c) { const e = new TextEncoder().encode(body); for (let i = 0; i < e.length; i += 37) c.enqueue(e.slice(i, i + 37)); c.close(); } }), { headers: { "content-type": "text/event-stream" } }) });
  expect(await ask(claudeOnly)).toBe("Hello world");
});

test("Claude HTTP errors: 401 auth, 403 auth, 429 limit, 529 and 500 transient, 400 bad", async () => {
  const kinds: [number, string, string, Kind][] = [
    [401, "authentication_error", "invalid x-api-key", "auth"], [403, "permission_error", "no access", "auth"], [429, "rate_limit_error", "This request would exceed your rate limit", "limit"],
    [529, "overloaded_error", "Overloaded", "transient"], [500, "api_error", "Internal server error", "transient"], [400, "invalid_request_error", "model: not found", "bad"],
  ];
  for (const [status, type, message, kind] of kinds) {
    network({ "api.anthropic.com": () => failure(status, type, message) });
    const e = await failed(claudeOnly);
    expect(e?.kind).toBe(kind);
    expect(e?.message).toContain(`Claude HTTP ${status}`);
    expect(e?.message).toContain(message);
  }
});

test("Claude credit balance too low (HTTP 400, or 402 billing_error) is a limit with a message that says what to do", async () => {
  const low = "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";
  for (const [status, type] of [[400, "invalid_request_error"], [402, "billing_error"]] as const) {
    network({ "api.anthropic.com": () => failure(status, type, low) });
    const e = await failed(claudeOnly);
    expect(e?.kind).toBe("limit");
    expect(e?.message).toContain("credit balance is too low");
    expect(e?.message).toMatch(/claim your Max plan's monthly API credits.*or add credits at platform\.claude\.com\/settings\/billing/);
  }
});

test("Claude error event inside a 200 stream maps like the HTTP error and fails the call", async () => {
  const mid = (type: string, message: string) => () => sse(enc([
    ["message_start", { type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], stop_reason: null } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    delta("{\"items\":"),
    ["error", { type: "error", error: { type, message } }],
  ]));
  network({ "api.anthropic.com": mid("overloaded_error", "Overloaded") });
  expect(await failed(claudeOnly)).toMatchObject({ kind: "transient", message: expect.stringContaining("Overloaded") });
  network({ "api.anthropic.com": mid("rate_limit_error", "slow down") });
  expect((await failed(claudeOnly))?.kind).toBe("limit");
  network({ "api.anthropic.com": mid("authentication_error", "bad key") });
  expect((await failed(claudeOnly))?.kind).toBe("auth");
  // a stream that just stops is a failure, not a short reply
  network({ "api.anthropic.com": () => sse(enc([delta("{\"items\":")])) });
  expect(await failed(claudeOnly)).toMatchObject({ kind: "transient", message: expect.stringContaining("stream ended") });
});

test("Claude refusal and max_tokens never become a reply", async () => {
  network({ "api.anthropic.com": () => sse(stream([], "refusal")) });
  expect(await failed(claudeOnly)).toMatchObject({ kind: "transient", message: expect.stringContaining("refusal") });
  network({ "api.anthropic.com": () => sse(stream(["{\"items\":[{\"id\":1,"], "max_tokens")) });
  expect(await failed(claudeOnly)).toMatchObject({ kind: "transient", message: expect.stringContaining("max_tokens") });
  network({ "api.anthropic.com": () => Response.json({ content: [{ type: "text", text: "{\"items\"" }], stop_reason: "max_tokens" }) });
  expect(await failed(claudeOnly)).toMatchObject({ message: expect.stringContaining("max_tokens") });
});

test("a thinking setting the model refuses steps down: disabled, then between_tools, then no field, and it is remembered", async () => {
  const bodies: Record<string, any>[] = [];
  const refuse = (...refused: string[]) => (c: Call) => {
    bodies.push(c.body);
    const t = c.body.thinking?.type;
    return refused.includes(t) ? failure(400, "invalid_request_error", `thinking.type: "${t}" is not supported for this model`) : sse(stream(["ok"]));
  };
  // Sonnet 5.5 rejects "disabled" and takes between_tools
  const sonnet = { ...claudeOnly, providers: { ...claudeOnly.providers, claude: { key: "k", model: "claude-sonnet-5-5" } } };
  network({ "api.anthropic.com": refuse("disabled") });
  expect(await ask(sonnet)).toBe("ok");
  expect(bodies.map((b) => b.thinking?.type)).toEqual(["disabled", "between_tools"]);
  bodies.length = 0;
  expect(await ask(sonnet)).toBe("ok"); // the accepted step is remembered: one request
  expect(bodies.map((b) => b.thinking?.type)).toEqual(["between_tools"]);
  // a model that takes neither (Opus 5.5) is sent no field
  bodies.length = 0;
  const opus = { ...claudeOnly, providers: { ...claudeOnly.providers, claude: { key: "k", model: "claude-opus-5-5" } } };
  network({ "api.anthropic.com": refuse("disabled", "between_tools") });
  expect(await ask(opus)).toBe("ok");
  expect(bodies.map((b) => b.thinking?.type)).toEqual(["disabled", "between_tools", undefined]);
  // an unrelated 400 (wrong model id) is not stepped around
  bodies.length = 0;
  network({ "api.anthropic.com": (c) => { bodies.push(c.body); return failure(400, "invalid_request_error", "model: claude-nope"); } });
  await expect(ask({ ...claudeOnly, providers: { ...claudeOnly.providers, claude: { key: "k", model: "claude-nope" } } })).rejects.toThrow("claude-nope");
  expect(bodies).toHaveLength(1);
});

test("fallback order puts Claude after ClinePass and before OpenRouter; a limit or rejected key moves on, a bad request does not", async () => {
  const keys = { clinepass: "c", claude: "a", openrouter: "o" };
  const limited = () => new Response(JSON.stringify({ error: { message: "Rate limit exceeded" } }), { status: 429 });
  const hosts = (calls: Call[]) => [...new Set(calls.map((c) => c.host))];
  let calls = network({ "api.cline.bot": limited, "api.anthropic.com": () => failure(429, "rate_limit_error", "slow down"), "openrouter.ai": openrouterOk });
  expect(await ask(config("clinepass", keys, true))).toBe("OpenRouter says hi");
  expect(hosts(calls)).toEqual(["api.cline.bot", "api.anthropic.com", "openrouter.ai"]);
  calls = network({ "api.cline.bot": limited, "api.anthropic.com": () => sse(stream(["Claude says hi"])), "openrouter.ai": openrouterOk });
  expect(await ask(config("clinepass", keys, true))).toBe("Claude says hi");
  expect(hosts(calls)).toEqual(["api.cline.bot", "api.anthropic.com"]);
  // Claude as the default: credit exhausted, rejected key, or an overloaded refusal all go to the next provider
  for (const answer of [failure(400, "invalid_request_error", "Your credit balance is too low to access the Anthropic API."), failure(401, "authentication_error", "invalid x-api-key"), failure(529, "overloaded_error", "Overloaded")]) {
    calls = network({ "api.anthropic.com": () => answer.clone(), "openrouter.ai": openrouterOk });
    expect(await ask(config("claude", { claude: "a", openrouter: "o" }, true))).toBe("OpenRouter says hi");
    expect(hosts(calls)).toEqual(["api.anthropic.com", "openrouter.ai"]);
  }
  calls = network({ "api.anthropic.com": () => failure(400, "invalid_request_error", "model: claude-nope"), "openrouter.ai": openrouterOk });
  await expect(ask(config("claude", { claude: "a", openrouter: "o" }, true))).rejects.toThrow("claude-nope");
  expect(hosts(calls)).toEqual(["api.anthropic.com"]);
  // no key: skipped, and alone it says so
  calls = network({ "openrouter.ai": openrouterOk });
  expect(await ask(config("claude", { openrouter: "o" }, true))).toBe("OpenRouter says hi");
  expect(hosts(calls)).toEqual(["openrouter.ai"]);
  await expect(ask(config("claude", {}, false))).rejects.toThrow("isn't set up");
});
