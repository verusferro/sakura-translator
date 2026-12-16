import { afterAll, expect, test } from "bun:test";
import { complete } from "../src/providers";
import { DEFAULTS, OPENROUTER_FREE, PROVIDER_IDS, PROVIDERS, type ProviderId, type Settings } from "../src/settings";
import { asFetch } from "./fetch-mock";

// Deterministic timelines of `complete()` against a scripted provider. Nothing waits for real: setTimeout and
// AbortSignal.timeout (the 60 s request limit, native, so fake timers cannot reach it) run on a virtual clock in
// milliseconds, and `go` jumps from timer to timer until the call settles.

/** `at`: ms after the request was sent. Text steps stream one chunk each; `end` finishes the reply; `reset` kills the connection. */
type Step = { at: number; text?: string; end?: true; reset?: true };
/** `hang`: no response at all. `status`: an HTTP error `after` ms. Otherwise 200 and headers `after` ms, then the steps (none = connected, then silent). */
type Plan = "hang" | { after: number; status: number } | { after: number; steps: Step[] };
type Host = "cline" | "openrouter";
type Send = { host: Host; at: number; aborted?: number };
/** What a call did: its result at virtual time `end`, every request it sent. */
type Run = { ok: boolean; text: string; end: number; sends: Send[]; sentAt(host: Host): number[] };

const enc = new TextEncoder();
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise<void>((res) => setImmediate(res)); };

async function go(settings: Settings, script: (host: Host, n: number) => Plan, parse: (text: string) => string = (t) => t): Promise<Run> {
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, fetch: globalThis.fetch, timeout: AbortSignal.timeout };
  const timers = new Map<number, { at: number; fn: () => void }>(), sends: Send[] = [], counts = { cline: 0, openrouter: 0 };
  let now = 0, seq = 0, done = false;
  globalThis.setTimeout = ((fn: () => void, ms = 0) => { timers.set(++seq, { at: now + ms, fn }); return seq; }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => { timers.delete(id); }) as typeof clearTimeout;
  AbortSignal.timeout = (ms: number) => { const c = new AbortController(); setTimeout(() => c.abort(new DOMException("The operation timed out.", "TimeoutError")), ms); return c.signal; };
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
    const host: Host = String(url).includes("cline.bot") ? "cline" : "openrouter", signal = init!.signal!, send: Send = { host, at: now };
    sends.push(send);
    signal.addEventListener("abort", () => { send.aborted = now; }, { once: true });
    const plan = script(host, ++counts[host]);
    const { promise, resolve, reject } = Promise.withResolvers<Response>();
    const refuse = () => reject(signal.reason);
    signal.addEventListener("abort", refuse, { once: true });
    if (plan === "hang") return promise;
    setTimeout(() => {
      signal.removeEventListener("abort", refuse);
      if (signal.aborted) return;
      if ("status" in plan) return resolve(new Response(JSON.stringify({ error: { message: `scripted ${plan.status}` } }), { status: plan.status }));
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
      signal.addEventListener("abort", () => { try { controller.error(signal.reason); } catch { /* already closed */ } }, { once: true });
      const emit = (o: object) => controller.enqueue(enc.encode(`data: ${JSON.stringify(o)}\n\n`));
      for (const s of plan.steps) setTimeout(() => {
        if (signal.aborted) return;
        if (s.reset) return controller.error(new Error("connection reset"));
        if (s.text) emit({ choices: [{ delta: { content: s.text }, finish_reason: null }] });
        if (s.end) { emit({ choices: [{ delta: {}, finish_reason: "stop" }] }); controller.close(); }
      }, send.at + s.at - now);
      resolve(new Response(body, { headers: { "content-type": "text/event-stream" } }));
    }, plan.after);
    return promise;
  }) as typeof fetch;
  try {
    const out = { ok: false, text: "", end: -1 };
    void complete(settings, "s", "u", parse, () => {})
      .then((v) => { out.ok = true; out.text = v; }, (e: Error) => { out.text = e.message; })
      .finally(() => { out.end = now; done = true; });
    await flush();
    for (let idle = 0; !done;) {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) { if (++idle > 50) throw new Error("hung: nothing left to wake"); await flush(); continue; }
      idle = 0; timers.delete(next[0]); now = Math.max(now, next[1].at); next[1].fn(); await flush();
    }
    await flush(); // the winner's cleanup aborts the losers
    return { ...out, sends, sentAt: (host) => sends.filter((s) => s.host === host).map((s) => s.at) };
  } finally {
    Object.assign(globalThis, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout, fetch: real.fetch });
    AbortSignal.timeout = real.timeout;
  }
}

const config = (fallback: boolean): Settings => ({
  ...DEFAULTS, provider: "clinepass", fallback,
  providers: Object.fromEntries(PROVIDER_IDS.map((id: ProviderId) => [id, { key: id === "clinepass" || id === "openrouter" ? "k" : "", model: PROVIDERS[id].model }])) as Settings["providers"],
});
const both = config(true), solo = config(false);
/** A healthy streamed reply "abcd": headers after `after`, the whole answer 1.25 s after the send (for the default 0.3 s). */
const answer = (after = 300): Plan => ({ after, steps: [{ at: after + 700, text: "ab" }, { at: after + 900, text: "cd" }, { at: after + 950, end: true }] });
/** ClinePass follows `plan` (by the nth request it gets); OpenRouter answers healthily. */
const cline = (plan: Plan | ((n: number) => Plan)) => (host: Host, n: number): Plan => host === "openrouter" ? answer() : typeof plan === "function" ? plan(n) : plan;

const table: string[] = [];
const secs = (ms: number[]) => `[${ms.map((t) => (t / 1000).toFixed(2)).join(", ")}]`;
const note = (name: string, r: Run) => table.push(`${name.padEnd(48)} ${r.ok ? "ok   " : "error"} at ${(r.end / 1000).toFixed(2).padStart(7)} s   ClinePass sends ${secs(r.sentAt("cline")).padEnd(34)} OpenRouter sends ${secs(r.sentAt("openrouter"))}`);
afterAll(() => console.log("\nworst-case timelines (virtual seconds)\n" + table.join("\n")));

test("a healthy answer that starts at once and then reasons silently is sent once", async () => {
  // ClinePass as measured: headers after ~0.9 s, ~7 s of hidden reasoning, then the reply in one burst
  const r = await go(both, cline({ after: 900, steps: [{ at: 8_000, text: "ab" }, { at: 8_700, text: "cd" }, { at: 8_750, end: true }] }));
  note("silent reasoning 8 s, fallback on", r);
  expect(r.text).toBe("abcd");
  expect(r.end).toBe(8_750);
  expect(r.sends).toHaveLength(1); // the duplicate used to go out at 2.5 s on every page
});

test("nobody answers at all: one duplicate after 4 s, the first to stream wins, the other is dropped", async () => {
  const r = await go(solo, cline((n) => (n === 1 ? "hang" : answer())));
  note("no answer at first, duplicate answers", r);
  expect(r.text).toBe("abcd");
  expect(r.sentAt("cline")).toEqual([0, 4_000]);
  expect(r.end).toBe(5_250);
  expect(r.sends[0]!.aborted).toBe(5_000); // dropped the moment the duplicate spoke
});

test("(a) a silent request with a fallback configured is given up after 30 s without text, with no second try", async () => {
  const silent = await go(both, cline({ after: 300, steps: [] })); // connected, 200, never speaks
  note("(a) silent stall after headers, fallback on", silent);
  expect(silent.text).toBe("abcd");
  expect(silent.sentAt("cline")).toEqual([0]); // headers arrived: no duplicate either
  expect(silent.sentAt("openrouter")).toEqual([30_000]);
  expect(silent.end).toBe(31_250);

  const hung = await go(both, cline("hang"));
  note("(a) no answer at all, fallback on", hung);
  expect(hung.sentAt("cline")).toEqual([0, 4_000]); // nothing came back, so the hedge went out; each is then cut 30 s after its own start
  expect(hung.sentAt("openrouter")).toEqual([34_000]);
  expect(hung.end).toBe(35_250);

  // reasoning that is merely slow is left alone
  const slow = await go(both, cline({ after: 900, steps: [{ at: 29_000, text: "ab" }, { at: 29_700, text: "cd" }, { at: 29_750, end: true }] }));
  note("(a) reasoning 29 s, fallback on", slow);
  expect(slow.text).toBe("abcd");
  expect(slow.sends).toHaveLength(1);
  expect(slow.end).toBe(29_750);
});

test("(b) a fast 5xx is not doubled: the fallback gets the request at once", async () => {
  const r = await go(both, cline({ after: 150, status: 503 }));
  note("(b) 503 after 0.15 s, fallback on", r);
  expect(r.text).toBe("abcd");
  expect(r.sentAt("cline")).toEqual([0]);
  expect(r.sentAt("openrouter")).toEqual([150]);
  expect(r.end).toBe(1_400);
});

test("(c) without a fallback the backoff rounds stay: 4 tries, 4 s / 8 s / 16 s apart, one send each", async () => {
  const fast = await go(solo, cline({ after: 150, status: 503 }));
  note("(c) 503 after 0.15 s, no fallback", fast);
  expect(fast.ok).toBe(false);
  expect(fast.text).toContain("HTTP 503");
  expect(fast.sentAt("cline")).toEqual([0, 4_150, 12_300, 28_450]);
  expect(fast.end).toBe(28_600);

  const stall = await go(solo, cline({ after: 300, steps: [] }));
  note("(c) silent stall after headers, no fallback", stall);
  expect(stall.ok).toBe(false);
  expect(stall.text).toContain("timed out");
  expect(stall.sentAt("cline")).toEqual([0, 64_000, 132_000, 208_000]);
  expect(stall.end).toBe(268_000);
});

test("(d) a leader that dies mid-stream is restarted at once", async () => {
  const dies: Plan = { after: 300, steps: [{ at: 1_000, text: "ab" }, { at: 3_000, reset: true }] };
  const once = await go(both, cline((n) => (n === 1 ? dies : answer())));
  note("(d) leader dies at 3 s, restart is healthy", once);
  expect(once.text).toBe("abcd");
  expect(once.sentAt("cline")).toEqual([0, 3_000]); // no backoff, no fallback
  expect(once.sentAt("openrouter")).toEqual([]);
  expect(once.end).toBe(4_250);

  const always = await go(both, cline(dies));
  note("(d) leader dies every time, fallback on", always);
  expect(always.sentAt("cline")).toEqual([0, 3_000]); // one restart per round, then on to the fallback
  expect(always.sentAt("openrouter")).toEqual([6_000]);
  expect(always.end).toBe(7_250);

  // the leader of a hedge race is restarted too (before, only an unhedged leader was)
  const late: Plan = { after: 5_000, steps: [{ at: 6_000, text: "ab" }, { at: 7_000, reset: true }] }; // opens after the hedge went out at 4 s
  const raced = await go(solo, cline((n) => (n === 1 ? late : n === 2 ? "hang" : answer())));
  note("(d) hedge race won, then the leader dies", raced);
  expect(raced.text).toBe("abcd");
  expect(raced.sentAt("cline")).toEqual([0, 4_000, 7_000]);
  expect(raced.sends[1]!.aborted).toBe(6_000); // dropped the moment the first attempt spoke
  expect(raced.end).toBe(8_250);
});

test("(e) a stream that goes silent after its first text is cut after 15 s and restarted, with or without a fallback", async () => {
  const stalls: Plan = { after: 300, steps: [{ at: 1_000, text: "ab" }] }; // then nothing
  const once = await go(solo, cline((n) => (n === 1 ? stalls : answer())));
  note("(e) stream stalls after 'ab', restart healthy", once);
  expect(once.text).toBe("abcd");
  expect(once.sentAt("cline")).toEqual([0, 16_000]);
  expect(once.end).toBe(17_250);

  const always = await go(both, cline(stalls));
  note("(e) stream stalls every time, fallback on", always);
  expect(always.sentAt("cline")).toEqual([0, 16_000]);
  expect(always.sentAt("openrouter")).toEqual([32_000]);
  expect(always.end).toBe(33_250);
});

test("(f) a whole reply that cannot be parsed is not a dead leader: one retry without a fallback, none with one", async () => {
  const refuses = (t: string) => { if (t !== "abcd") throw new Error("no JSON object in: " + t); return t; };
  const junk: Plan = { after: 300, steps: [{ at: 1_000, text: "zz" }, { at: 1_100, end: true }] }; // streams, finishes, but is not usable
  const solo1 = await go(solo, cline(junk), refuses);
  note("(f) unusable reply every time, no fallback", solo1);
  expect(solo1.ok).toBe(false);
  expect(solo1.text).toContain("no JSON object");
  expect(solo1.sentAt("cline")).toEqual([0, 5_100]); // the original and ONE retry (after the 4 s backoff): was 8 sends over 26 s, each round restarted as a "dead leader"

  const fell = await go(both, cline(junk), refuses);
  note("(f) unusable reply every time, fallback on", fell);
  expect(fell.text).toBe("abcd");
  expect(fell.sentAt("cline")).toEqual([0]); // moves on at once
  expect(fell.sentAt("openrouter")).toEqual([1_100]);

  const healed = await go(solo, cline((n) => (n === 1 ? junk : answer())), refuses);
  note("(f) unusable reply once, no fallback", healed);
  expect(healed.text).toBe("abcd");
  expect(healed.sentAt("cline")).toEqual([0, 5_100]);
});

// OpenRouter "Free": every request spends the free quota (50 a day without purchased credits), so a page must cost exactly one request when nothing fails.
const freeConfig = (fallback: boolean): Settings => { const c = config(fallback); return { ...c, provider: "openrouter", providers: { ...c.providers, openrouter: { key: "k", model: OPENROUTER_FREE } } }; };
const freeBoth = freeConfig(true), freeSolo = freeConfig(false);
/** OpenRouter follows `plan` (by the nth request it gets); ClinePass answers healthily. */
const free = (plan: Plan | ((n: number) => Plan)) => (host: Host, n: number): Plan => host === "cline" ? answer() : typeof plan === "function" ? plan(n) : plan;

test("(g) Free never sends a hedge duplicate, however late the headers or silent the request", async () => {
  const late: Plan = { after: 10_000, steps: [{ at: 10_700, text: "ab" }, { at: 10_900, text: "cd" }, { at: 10_950, end: true }] };
  const r = await go(freeSolo, free(late));
  note("(g) Free, headers after 10 s", r);
  expect(r.text).toBe("abcd");
  expect(r.sentAt("openrouter")).toEqual([0]);
  expect(r.end).toBe(10_950);
  const paid = await go({ ...solo, provider: "openrouter" }, free(late)); // control: the same timeline on a paid OpenRouter model gets its duplicate at 4 s
  expect(paid.sentAt("openrouter")).toEqual([0, 4_000]);

  const hung = await go(freeSolo, free("hang")); // no answer at all: only the 60 s request limit and the backoff rounds, never a second request in flight
  note("(g) Free, no answer at all, no fallback", hung);
  expect(hung.ok).toBe(false);
  expect(hung.sentAt("openrouter")).toEqual([0, 64_000, 132_000, 208_000]);
  expect(hung.end).toBe(268_000);

  const cut = await go(freeBoth, free("hang")); // with another provider the 30 s silence limit hands over, still after one request
  note("(g) Free, no answer at all, fallback on", cut);
  expect(cut.text).toBe("abcd");
  expect(cut.sentAt("openrouter")).toEqual([0]);
  expect(cut.sentAt("cline")).toEqual([30_000]);
});

test("(h) Free 429: one request, then the next provider at once; without one, the backoff rounds end with the free-limit message", async () => {
  const fell = await go(freeBoth, free({ after: 200, status: 429 }));
  note("(h) Free 429, fallback on", fell);
  expect(fell.text).toBe("abcd");
  expect(fell.sentAt("openrouter")).toEqual([0]);
  expect(fell.sentAt("cline")).toEqual([200]);

  const dry = await go(freeSolo, free({ after: 200, status: 429 }));
  note("(h) Free 429, no fallback", dry);
  expect(dry.ok).toBe(false);
  expect(dry.text).toContain("OpenRouter free limit reached");
  expect(dry.text).toContain("HTTP 429");
  expect(dry.sentAt("openrouter")).toEqual([0, 4_200, 12_400, 28_600]);
});

test("(i) Free with an unusable reply: one more ask without a fallback (two requests), none with one", async () => {
  let n = 0;
  const healed = await go(freeSolo, free(answer()), (t) => { if (!n++) throw new Error("no JSON object in: " + t); return t; });
  note("(i) Free, unusable reply once, no fallback", healed);
  expect(healed.text).toBe("abcd");
  expect(healed.sentAt("openrouter")).toEqual([0, 5_250]);

  const junk: Plan = { after: 300, steps: [{ at: 1_000, text: "zz" }, { at: 1_100, end: true }] };
  const moved = await go(freeBoth, free(junk), (t) => { if (t !== "abcd") throw new Error("no JSON object in: " + t); return t; });
  note("(i) Free, unusable reply, fallback on", moved);
  expect(moved.text).toBe("abcd");
  expect(moved.sentAt("openrouter")).toEqual([0]);
  expect(moved.sentAt("cline")).toEqual([1_100]);
});

// Gemini's free tier (500 requests a day) is spent by every request: the host label "openrouter" below is only the harness's name for any non-ClinePass endpoint.
const geminiConfig = (fallback: boolean): Settings => { const c = config(fallback); return { ...c, provider: "gemini", providers: { ...c.providers, gemini: { key: "k", model: PROVIDERS.gemini.model } } }; };

test("(j) Gemini never sends a hedge duplicate, however late the headers", async () => {
  const late: Plan = { after: 10_000, steps: [{ at: 10_700, text: "ab" }, { at: 10_900, text: "cd" }, { at: 10_950, end: true }] };
  const r = await go(geminiConfig(false), free(late));
  note("(j) Gemini, headers after 10 s", r);
  expect(r.text).toBe("abcd");
  expect(r.sentAt("openrouter")).toEqual([0]);
});

test("(k) Gemini 429 is a limit: one request, then the next provider at once", async () => {
  const fell = await go(geminiConfig(true), free({ after: 200, status: 429 }));
  note("(k) Gemini 429, fallback on", fell);
  expect(fell.text).toBe("abcd");
  expect(fell.sentAt("openrouter")).toEqual([0]);
  expect(fell.sentAt("cline")).toEqual([200]);
});

test("custom provider: base URL or full endpoint, the user's model, and no Authorization header without a key", async () => {
  const calls: { url: string; headers: Record<string, string>; body: Record<string, any> }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = asFetch(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string>, body: JSON.parse(String(init?.body)) });
    return Response.json({ choices: [{ message: { content: "ok" } }] });
  });
  const ask = (url: string, key: string) => complete({ ...DEFAULTS, provider: "custom", fallback: false,
    providers: { ...DEFAULTS.providers, custom: { key, model: "llama3", url } } }, "s", "u", (t) => t);
  try {
    expect(await ask("http://localhost:11434/v1", "")).toBe("ok");
    expect(calls[0]).toMatchObject({ url: "http://localhost:11434/v1/chat/completions", body: { model: "llama3" } });
    expect(calls[0]!.headers.Authorization).toBeUndefined();
    await ask("http://localhost:8080/v1/chat/completions", "k");
    expect(calls[1]).toMatchObject({ url: "http://localhost:8080/v1/chat/completions", headers: { Authorization: "Bearer k" }, body: { model: "llama3" } });
  } finally { globalThis.fetch = realFetch; }
});

test("custom provider: a model that refuses temperature is asked again without it, and a redirect is never followed", async () => {
  const bodies: Record<string, unknown>[] = [], redirects: (RequestRedirect | undefined)[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = asFetch(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body); redirects.push(init?.redirect);
    return "temperature" in body
      ? Response.json({ error: { message: "Unsupported value: 'temperature' does not support 0 with this model." } }, { status: 400 })
      : Response.json({ choices: [{ message: { content: "ok" } }] });
  });
  const s: Settings = { ...DEFAULTS, provider: "custom", fallback: false, providers: { ...DEFAULTS.providers, custom: { key: "", model: "reasoner-1", url: "https://api.example.test/v1" } } };
  try {
    expect(await complete(s, "s", "u", (t) => t)).toBe("ok");
    expect(bodies.map((b) => "temperature" in b)).toEqual([true, false]);
    expect(redirects).toEqual(["error", "error"]); // a 307/308 to another server would carry the page text there
  } finally { globalThis.fetch = realFetch; }
});
