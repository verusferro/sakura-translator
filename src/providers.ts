// Translation providers. Each answers `chat(system, user) → text`; `complete()` adds what every provider needs: a
// hedged duplicate for answers slow to start, retries with backoff (only when nothing else can answer), and (when enabled) fallback to the other configured providers.
// Environment-agnostic (fetch only), except chatgpt, which reads its tokens through ./chatgpt.
import { accessToken, SignedOut, status as chatgptStatus } from "./chatgpt";
import { FREE_MODELS, OPENROUTER_FREE, PROVIDERS, tryOrder, type ProviderConfig, type ProviderId, type Settings } from "./settings";

/** limit: quota/rate limit/no credit · auth: key or sign-in rejected · transient: network, timeout, 5xx · bad: the request itself is wrong (model id…) */
export type Kind = "limit" | "auth" | "transient" | "bad";
export class ProviderError extends Error {
  constructor(message: string, readonly kind: Kind, readonly status = 0) { super(message); }
}
/** `onText` (optional) runs whenever reply text arrives and asks the server to stream the reply, so `complete()` can tell a slow reply from a dead one; without it the reply is requested whole. `onOpen` runs when the server starts answering (response headers), before any text. */
export type Opts = { signal?: AbortSignal; onText?: () => void; onOpen?: () => void; /** sampling temperature of the OpenAI-style providers (default 0); the others ignore it */ temperature?: number };

const LIMIT = /quota|rate.?limit|usage_limit|limit.exceeded|resource_exhausted|too many requests|credit balance|insufficient.{0,20}(?:credit|fund|quota|balance)/i;
function kindOf(status: number, detail: string): Kind {
  if (status === 401 || (status === 400 && /valid api key|API_KEY_INVALID/i.test(detail))) return "auth"; // not tuned: HTTP status codes; Google answers a wrong key with 400
  if (status === 429 || status === 402 || (status < 500 && LIMIT.test(detail))) return "limit";
  if (status === 403) return "auth"; // not tuned: HTTP status code
  return status >= 500 || status === 408 ? "transient" : "bad";
}
/** Characters of a vendor's error text kept in a ProviderError and shown to the user: one readable message. Unmeasured (a size bound, no error body was ever measured against it). Test: test/rules-behaviour.test.ts "error text is kept to 200 characters, and 80 of it reach the log". */
const ERROR_DETAIL = 200;
/** Error bodies differ per vendor ({error:{message}}, {detail}, [{error:{status}}]): keep every readable field. */
function httpError(label: string, status: number, body: string): ProviderError {
  let detail = body;
  try {
    const j = JSON.parse(body);
    const e = (Array.isArray(j) ? j[0] : j)?.error ?? j;
    detail = [e?.code, e?.type, e?.status, e?.message ?? e?.detail ?? j?.detail, e?.param].filter((x) => typeof x === "string" && x).join(" ") || body;
  } catch { /* not JSON: the raw text is the detail */ }
  detail = detail.slice(0, ERROR_DETAIL);
  const kind = kindOf(status, detail);
  const hint = /usage_limit/.test(detail) ? " (see chatgpt.com/settings/usage)"
    : label === "Claude" && /credit balance/i.test(detail) ? " (claim your Max plan's monthly API credits at claude.ai under Settings, Billing, or add credits at platform.claude.com/settings/billing)"
    // not tuned: HTTP status 429. Google's 429 RESOURCE_EXHAUSTED names the quota in the body (quotaId …PerDay… / …PerMinute…), often past the 200 characters kept in `detail`
    : label === "Gemini" && status === 429 ? (/per.?day|daily/i.test(body) ? " (the Gemini daily free quota is used up; it resets at midnight Pacific time)" : /per.?minute/i.test(body) ? " (the Gemini per-minute rate limit was hit; it clears within a minute)" : " (the Gemini quota or rate limit is used up)") : "";
  return new ProviderError(`${label} HTTP ${status}: ${detail}${hint}`, kind, status);
}
const asProviderError = (e: unknown, label: string) => e instanceof ProviderError ? e : new ProviderError(`${label}: ${e instanceof Error ? e.message : e}`, "transient");

/** Hard limit of one provider request (connect, reasoning and streaming together), so a request that never ends frees its caller. Named in PLAN 3.2, never measured: DeepSeek's hidden reasoning took 7-25 s and a few replies up to 77 s (PLAN 0.3.3), so the slowest of those are cut. Test: providers.test.ts "(c)" (a silent stall is cut at 60 s: sends at 0 and 64 s, the 4 s backoff after the cut). */
const REQUEST_LIMIT = 60_000;
async function post(label: string, url: string, headers: Record<string, string>, body: object, o: Opts): Promise<Response> {
  const timeout = AbortSignal.timeout(REQUEST_LIMIT);
  let r: Response;
  try {
    r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout });
  } catch (e) { throw asProviderError(e, label); }
  if (!r.ok) throw httpError(label, r.status, await r.text().catch(() => ""));
  o.onOpen?.();
  return r;
}

type Completion = { choices?: { message?: { content?: string; refusal?: string }; delta?: { content?: string | null; refusal?: string | null }; finish_reason?: string | null }[] };
type InBody = { data?: Completion; error?: { code?: number | string; message?: string } };
/** Errors may arrive inside a 200 (or as a stream event). */
function bodyError(label: string, error: NonNullable<InBody["error"]>): ProviderError {
  const code = Number(error.code);
  return httpError(label, code >= 400 ? code : 502, JSON.stringify({ error })); // not tuned: HTTP status (a code below 400 is no error status; 502 stands for a bad upstream)
}
const emptyReply = (label: string, why?: string | null) => new ProviderError(`${label}: ${why || "empty response"}`, "transient");

/** Chat-completions stream events → the reply, complete at `finish_reason` or `[DONE]`. */
function chunks(label: string, onText: () => void): (e: unknown) => string | undefined {
  let text = "", refusal = "";
  const finish = () => { if (!text.trim()) throw emptyReply(label, refusal); return text.trim(); };
  return (data) => {
    if (data === "[DONE]") return finish();
    const e = data as Completion & InBody;
    if (e.error) throw bodyError(label, e.error);
    const choice = (e.data ?? e).choices?.[0];
    if (choice?.delta?.content) { text += choice.delta.content; onText(); }
    if (choice?.delta?.refusal) refusal += choice.delta.refusal;
    if (choice?.finish_reason === "error") throw new ProviderError(`${label}: the model stopped with an error`, "transient");
    return choice?.finish_reason ? finish() : undefined;
  };
}

/** OpenAI-style chat completions (ClinePass, OpenRouter). With `onText` the reply streams; a server that ignores `stream` and answers with JSON still works (the text arrives at once). */
async function completions(label: string, url: string, c: ProviderConfig, system: string, user: string, extra: object, o: Opts, headers: Record<string, string> = {}): Promise<string> {
  const r = await post(label, url, { Authorization: `Bearer ${c.key}`, ...(o.onText ? { Accept: "text/event-stream" } : {}), ...headers },
    // temperature 0: the same OCR text must give the same English on every reload, not a fresh sample
    { model: c.model, temperature: o.temperature ?? 0, ...extra, messages: [{ role: "system", content: system }, { role: "user", content: user }], ...(o.onText ? { stream: true } : {}) }, o);
  if (o.onText && r.headers.get("content-type")?.includes("text/event-stream")) return events(r.body!, chunks(label, o.onText), label);
  // Cline wraps the completion as {data: …}; the others return it bare.
  const body = await r.json() as Completion & InBody;
  if (body.error) throw bodyError(label, body.error);
  const msg = (body.data ?? body).choices?.[0]?.message;
  const text = (msg?.content ?? "").trim();
  if (!text) throw emptyReply(label, msg?.refusal);
  o.onText?.();
  return text;
}

// Optional request fields (reasoning/thinking off) that a model may refuse with HTTP 400: step down the list until one
// is accepted, and remember which, so the extra round trip happens once.
const accepted = new Map<string, number>();
async function lenient(id: string, steps: object[], send: (extra: object) => Promise<string>): Promise<string> {
  for (let i = accepted.get(id) ?? 0; ; i++) {
    try {
      const text = await send(steps[i] ?? {});
      accepted.set(id, i);
      return text;
    } catch (e) {
      if (!(e instanceof ProviderError && e.kind === "bad" && /reasoning|thinking|effort/i.test(e.message)) || i >= steps.length - 1) throw e;
    }
  }
}

/** Server-sent events: `on` gets each event's JSON data (`[DONE]` as that string) and returns the reply once it is
 * complete. A stream that ends before that is a failure. */
async function events(body: ReadableStream<Uint8Array>, on: (data: unknown) => string | undefined, label: string): Promise<string> {
  const reader = body.getReader(), decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new ProviderError(`${label}: stream ended before the response completed`, "transient");
      buffer += decoder.decode(value, { stream: true });
      for (let i = buffer.search(/\r?\n\r?\n/); i >= 0; i = buffer.search(/\r?\n\r?\n/)) {
        const block = buffer.slice(0, i);
        buffer = buffer.slice(i).replace(/^\r?\n\r?\n/, "");
        const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
        if (!data) continue;
        const text = on(data === "[DONE]" ? data : JSON.parse(data));
        if (text !== undefined) return text;
      }
    }
  } finally { void reader.cancel().catch(() => undefined); }
}

/** Responses API stream: success only after `response.completed`; a stream that ends any other way is a failure. */
function responses(onText?: () => void): (e: unknown) => string | undefined {
  let text = "", refusal = "";
  const fail = (detail: string) => new ProviderError(`ChatGPT: ${detail}`, LIMIT.test(detail) ? "limit" : "transient");
  return (data) => {
    if (data === "[DONE]") return undefined;
    const e = data as { type: string; delta?: string; refusal?: string; code?: string; message?: string; response?: { error?: { code?: string; message?: string } } };
    if (e.type === "response.output_text.delta") { text += e.delta ?? ""; onText?.(); }
    else if (e.type === "response.refusal.delta") refusal += e.delta ?? "";
    else if (e.type === "response.refusal.done" && e.refusal) refusal ||= e.refusal;
    else if (e.type === "response.completed") {
      if (!text.trim()) throw fail(refusal.trim() || "empty response");
      return text;
    }
    else if (e.type === "response.failed") throw fail(`${e.response?.error?.code ?? "response failed"} ${e.response?.error?.message ?? ""}`.trim());
    else if (e.type === "error") throw fail(`${e.code ?? "error"} ${e.message ?? ""}`.trim());
    else if (e.type === "response.incomplete") throw fail("response incomplete");
    return undefined;
  };
}

/** Messages API error types → the HTTP status they carry outside a stream, so a mid-stream `error` event maps to the same Kind as the HTTP error. */
const CLAUDE_STATUS: Record<string, number> = { authentication_error: 401, billing_error: 402, permission_error: 403, not_found_error: 404, rate_limit_error: 429, invalid_request_error: 400, timeout_error: 504, overloaded_error: 529 };
const claudeError = (error: { type?: string; message?: string }) => httpError("Claude", CLAUDE_STATUS[error.type ?? ""] ?? 500, JSON.stringify({ error }));
/** A reply cut at `max_tokens` is unusable JSON; a `refusal` (Haiku 5.5's safety classifiers) has no text. Both move on to the next provider. */
function claudeReply(text: string, stop?: string): string {
  if (stop === "max_tokens") throw emptyReply("Claude", "reply cut off at max_tokens");
  if (!text.trim()) throw emptyReply("Claude", stop === "refusal" ? "the model declined to answer (refusal)" : undefined);
  return text.trim();
}
/** Messages API stream → the reply, complete at `message_stop`. Thinking, ping and unknown events are ignored. */
function claudeStream(onText: () => void): (e: unknown) => string | undefined {
  let text = "", stop: string | undefined;
  return (data) => {
    const e = data as { type?: string; delta?: { type?: string; text?: string; stop_reason?: string }; error?: { type?: string; message?: string } };
    if (e.type === "error") throw claudeError(e.error ?? {});
    if (e.type === "content_block_delta" && e.delta?.type === "text_delta" && e.delta.text) { text += e.delta.text; onText(); }
    else if (e.type === "message_delta") stop = e.delta?.stop_reason ?? stop;
    return e.type === "message_stop" ? claudeReply(text, stop) : undefined;
  };
}

/** Output cap of a Claude request (the API requires one; a cap, not a cost): the largest cached page reply is about 1.5k tokens, so 8192 leaves room (see `claude`). Never measured against a live request; test/rules-behaviour.test.ts "Claude is asked for at most 8192 output tokens". */
const CLAUDE_MAX_TOKENS = 8192;
/**
 * Claude Messages API with the user's own API key (a Max plan's monthly API credits are spent by keys of its linked Console organization; the
 * plan login and Claude Code tokens are not used). Facts from the docs 2026-10-25, no live request yet: `x-api-key`, `anthropic-version: 2023-06-01`
 * and `anthropic-dangerous-direct-browser-access: true` (the CORS opt-in); `max_tokens` is required (a cap, not a cost: the largest cached page reply
 * is about 1.5k tokens, 8192 leaves room on the 30% larger tokenizer); `system` is top-level. Haiku 5.5 thinks (adaptive) unless `thinking:{type:"disabled"}`
 * is sent (accepted at effort high or below; the default effort is medium). Sonnet 5.5 rejects "disabled" with 400 and takes `between_tools` instead;
 * a model that takes neither (Opus 5.5) steps down to no field. No `temperature`: Haiku/Sonnet/Opus 5.5 answer 400 to any non-default value, so these
 * replies are sampled at the default 1.0 and the same OCR text can come back worded differently on a reload.
 */
async function claude(c: ProviderConfig, system: string, user: string, o: Opts): Promise<string> {
  return lenient(`claude:${c.model}`, [{ thinking: { type: "disabled" } }, { thinking: { type: "between_tools" } }, {}], async (x) => {
    const r = await post("Claude", "https://api.anthropic.com/v1/messages",
      { "x-api-key": c.key, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true", ...(o.onText ? { Accept: "text/event-stream" } : {}) },
      { model: c.model, max_tokens: CLAUDE_MAX_TOKENS, system, messages: [{ role: "user", content: user }], ...x, ...(o.onText ? { stream: true } : {}) }, o);
    if (o.onText && r.headers.get("content-type")?.includes("text/event-stream")) return events(r.body!, claudeStream(o.onText), "Claude");
    const body = await r.json() as { content?: { type?: string; text?: string }[]; stop_reason?: string };
    const text = claudeReply((body.content ?? []).map((b) => (b.type === "text" ? b.text ?? "" : "")).join(""), body.stop_reason);
    o.onText?.();
    return text;
  });
}

const signedIn = (force: boolean) => accessToken(force).catch((e) => { throw e instanceof SignedOut ? new ProviderError(e.message, "auth") : e; });

const OPENROUTER = "https://openrouter.ai/api/v1/chat/completions";
/**
 * OpenRouter "Free": one request with the `models` fallback list (docs: https://openrouter.ai/docs/guides/routing/model-fallbacks). OpenRouter itself moves to the
 * next model on a rate limit, downtime or when the account's privacy settings leave no endpoint (verified live: a first model that answered 429, and a
 * `data_collection:"deny"` request that skipped both NVIDIA models, were each served by the next one). It is one request to us whichever model answers.
 * Reasoning off with `enabled:false`: all three models honoured it (0 reasoning tokens in 21 of 21 live requests); ultra left thinking on took 37 s for the same answers.
 * A model that refuses the field steps down to none. The model value `free` is not an id, so `c.model` becomes the primary.
 */
const openrouterFree: Chat = (c, system, user, o) => {
  const list = { models: FREE_MODELS };
  return lenient("openrouter:free", [{ ...list, reasoning: { enabled: false } }, list],
    (x) => completions("OpenRouter", OPENROUTER, { ...c, model: FREE_MODELS[0] }, system, user, x, o))
    .catch((e) => {
      // not tuned: HTTP status 429. The 429 body only says which pool was busy; name the limits that decide whether waiting helps
      throw e instanceof ProviderError && e.kind === "limit" && e.status === 429
        ? new ProviderError(`OpenRouter free limit reached (free models allow 20 requests a minute and 50 a day, 1,000 once 10 credits were ever bought, and their upstream pools are shared and often busy): ${e.message}`, "limit", 429)
        : e;
    });
};

/** OpenCode Go asks a client to name itself in its user agent and send one stable `x-opencode-session` (routing, prompt cache): one per background run. */
const OPENCODE_HEADERS = { "User-Agent": "sakura-translator/1", "x-opencode-session": `ses_${crypto.randomUUID().replaceAll("-", "")}` };
type Chat = (c: ProviderConfig, system: string, user: string, o: Opts) => Promise<string>;
const CHAT: Record<ProviderId, Chat> = {
  // `reasoning.enabled:false` only hides the thinking text on deepseek-v4.1-flash (751 of 931 output tokens were reasoning, 7 s before the first
  // text); qwen3.7-plus accepts it and does not reason at all. Kept for models that honour it.
  clinepass: (c, system, user, o) => completions("ClinePass", "https://api.cline.bot/api/v1/chat/completions", c, system, user, { reasoning: { enabled: false } }, o),
  claude,
  // Reasoning as low as the model allows: "none", else "low" (DeepSeek's lowest on Go), else the model's default.
  opencode: (c, system, user, o) => lenient(`opencode:${c.model}`, [{ reasoning_effort: "none" }, { reasoning_effort: "low" }, {}],
    (x) => completions("OpenCode Go", "https://opencode.ai/inference/go/openai/v1/chat/completions", c, system, user, x, o, OPENCODE_HEADERS)),
  runinfra: (c, system, user, o) => completions("RunInfra", "https://api.runinfra.ai/v1/chat/completions", c, system, user, { reasoning_effort: "none", ...(o.onText ? { stream_options: { include_usage: true } } : {}) }, o),
  // Gemini 3 cannot turn thinking off; "minimal" is its lowest level. A model that refuses the field steps down to none.
  gemini: (c, system, user, o) => lenient(`gemini:${c.model}`, [{ reasoning_effort: "minimal" }, {}],
    (x) => completions("Gemini", "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", c, system, user, x, o)),
  // `effort:"none"` verified on the wire to give 0 reasoning tokens on deepseek-v4.1-flash-1017; a model that refuses it steps down to no field.
  // The 1017 snapshot is only fast and cheap on some hosts (Sail fp4, DeepInfra fp8: 2.9 s whole page, about $0.0002), so prefer them but allow any
  // other host; `require_parameters` keeps a fallback host from ignoring reasoning-off (every listed 1017 endpoint supports `reasoning`).
  openrouter: (c, system, user, o) => {
    if (c.model === OPENROUTER_FREE) return openrouterFree(c, system, user, o);
    const host = c.model === "deepseek/deepseek-v4.1-flash-1017" ? { provider: { order: ["sail-research/fp4", "deepinfra/fp8"], allow_fallbacks: true, require_parameters: true } } : {};
    return lenient(`openrouter:${c.model}`, [{ reasoning: { effort: "none" }, ...host }, host],
      (x) => completions("OpenRouter", OPENROUTER, c, system, user, x, o));
  },
  // ChatGPT plan route (preview): store:false and stream:true are required; effort `none` may be refused → minimal → default
  chatgpt: (c, system, user, o) => lenient(`chatgpt:${c.model}`, [{ reasoning: { effort: "none" } }, { reasoning: { effort: "minimal" } }, {}], async (x) => {
    const call = async (force: boolean) => {
      const r = await post("ChatGPT", "https://api.openai.com/v1/responses", { Authorization: `Bearer ${await signedIn(force)}`, Accept: "text/event-stream" },
        { model: c.model, instructions: system, input: [{ role: "user", content: user }], store: false, stream: true, ...x }, o);
      return events(r.body!, responses(o.onText), "ChatGPT");
    };
    try { return await call(false); } catch (e) {
      if (e instanceof ProviderError && e.status === 401) return call(true); // not tuned: HTTP status 401; the token was revoked or rotated: refresh once
      throw e;
    }
  }),
};

export const provider = (id: ProviderId, c: ProviderConfig) => ({ chat: (system: string, user: string, opts: Opts = {}) => CHAT[id](c, system, user, opts) });

/** Providers a translation may use, in order: the default if set up, then (fallback on) the other set-up ones. */
export async function usable(s: Settings): Promise<ProviderId[]> {
  const planUsage = (s.fallback || s.provider === "chatgpt") && (await chatgptStatus()).planUsage;
  return tryOrder(s, planUsage);
}

const sleep = (ms: number) => { const { promise, resolve } = Promise.withResolvers<void>(); setTimeout(resolve, ms); return promise; };
/** Longest silence tolerated once a reply has started streaming (healthy streams pause for well under a second, unmeasured beyond that). Test: providers.test.ts "(e)" (cut at 15 s, restarted). */
export const STREAM_GAP = 15_000;
/** Longest silence before the first text when another provider can take over. Only reasoning models are ever this slow (qwen3.7-plus
 * starts in under 3 s): ClinePass DeepSeek's hidden reasoning takes 7-25 s typically, 30 s+ for a few percent of pages (97 cached replies)
 * and for some inputs never ends; retrying the same provider would only repeat it. */
export const FIRST_TEXT = 30_000;

/**
 * Run `once`; if the server hasn't started answering (no response headers, no text) after `ms`, run it again and take the
 * first answer; the loser is aborted. An attempt that fails before it ever produced text (HTTP error, network, timeout)
 * fails the round at once, without a duplicate: whether to retry or move on is the caller's. The attempt that produces
 * text first is the leader and the others are aborted at once; if it then fails, the next attempt starts immediately (it
 * has proven the provider alive). Attempts are also cut when silent: for `firstText` ms before their first text (if
 * given), then for STREAM_GAP between texts; the request's own 60 s limit still bounds the whole reply. `ms` of Infinity never sends a duplicate.
 */
function hedged<T>(once: (signal: AbortSignal, onText: () => void, onOpen: () => void) => Promise<T>, ms: number, firstText?: number): Promise<T> {
  const ctl: AbortController[] = [];
  let leader = -1, settled = false, open = false;
  const start = () => {
    const me = ctl.push(new AbortController()) - 1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const watch = (quiet?: number) => {
      clearTimeout(timer);
      if (quiet) timer = setTimeout(() => ctl[me]!.abort(new Error(`no text for ${quiet / 1000} s`)), quiet);
    };
    watch(firstText);
    return once(ctl[me]!.signal, () => {
      watch(STREAM_GAP);
      open = true;
      if (leader < 0) { leader = me; ctl.forEach((c, i) => i !== me && c.abort()); }
    }, () => { open = true; }).finally(() => clearTimeout(timer));
  };
  const run = (): Promise<T> => {
    const me = ctl.length;
    return start().catch((e) => { if (leader !== me) throw e; leader = -1; return start(); });
  };
  const first = run();
  if (!Number.isFinite(ms)) return first.finally(() => ctl.forEach((c) => c.abort()));
  void first.then(() => { settled = true; }, () => { settled = true; });
  const second = Promise.race([sleep(ms), first.catch(() => undefined)]).then(() => (open || settled ? first : run()));
  return Promise.any([first, second]).finally(() => ctl.forEach((c) => c.abort()));
}

/** A duplicate request goes out only when no response headers (and no text) arrived within this time. Measured headers: DeepSeek 0.9-2.1 s, qwen 1.6-2.5 s (PLAN 3.2), so the nearest pass is 2.5 s (38% under the cut-off); no late header was ever measured, the nearest fail is "no headers at all". Test: providers.test.ts "nobody answers at all" (duplicate at 4 s) and "a healthy answer that starts at once ... is sent once". */
const HEDGE_DELAY = 4_000;
/** The same wait for ChatGPT, whose duplicate spends plan usage: a longer wait. Unmeasured; test/rules-behaviour.test.ts "a ChatGPT duplicate goes out after 6 s, not 4". */
const HEDGE_DELAY_CHATGPT = 6_000;
/** Wait before retry round n of a provider with no alternative: 2 s x 2^n (4, 8, 16 s). PLAN 3.2 ("backoff rounds of 4, 8 and 16 s"); never measured. Test: providers.test.ts "(c)". */
const BACKOFF = 2_000;
/** Retry rounds after the first attempt (4 attempts in all), only for a provider that has no other provider to hand over to. PLAN 3.2, never measured. Test: providers.test.ts "(c)". */
const MAX_RETRIES = 3;
/** Characters of an error message put in a log line (and of the Test button's reply shown): one log line. Unmeasured. Test: the same "error text is kept to 200 characters, and 80 of it reach the log". */
const LOG_TEXT = 80;
/**
 * One translation call with the default provider, then the others if `fallback` is on. `parse` turns the whole reply into
 * the result; it runs after the hedge, never inside it, so a reply that arrived complete but is unusable (not JSON, empty,
 * filtered, truncated) is not mistaken for a dead stream and restarted. It gets one more ask without a fallback, none with
 * one. Throws a ProviderError whose message names every provider that failed.
 */
export async function complete<T>(s: Settings, system: string, user: string, parse: (text: string) => T, log: (msg: string) => void = () => {}, temperature?: number): Promise<T> {
  const ids = await usable(s);
  if (!ids.length) throw new ProviderError(`${PROVIDERS[s.provider].label} isn't set up: open the extension's options`, "auth");
  const failures: string[] = [];
  let kind: Kind = "bad";
  for (const [i, id] of ids.entries()) {
    const label = PROVIDERS[id].label, next = ids[i + 1];
    // Only a request nobody has answered yet gets a duplicate. Headers come in 0.9-2.1 s from DeepSeek (an early role chunk, then 7-25 s of
    // silent reasoning) and in 1.6-2.5 s from qwen (opened at its first token), so 4 s leaves both alone. A ChatGPT duplicate spends plan usage: wait longer.
    // An OpenRouter Free or Gemini duplicate spends the daily free quota (OpenRouter's 50 a day; Gemini's 500 a day on its free tier): never send one.
    const free = (id === "openrouter" && s.providers[id].model === OPENROUTER_FREE) || id === "gemini";
    const hedge = free ? Infinity : id === "chatgpt" ? HEDGE_DELAY_CHATGPT : HEDGE_DELAY;
    const once = (signal: AbortSignal, onText: () => void, onOpen: () => void) => provider(id, s.providers[id]).chat(system, user, { signal, onText, onOpen, temperature }).catch((e) => { throw asProviderError(e, label); });
    try {
      for (let attempt = 0, unusable = 0; ; attempt++) {
        if (attempt) await sleep(BACKOFF * 2 ** attempt);
        let text: string;
        try { text = await hedged(once, hedge, next ? FIRST_TEXT : undefined); } catch (e) {
          const errs = (e instanceof AggregateError ? e.errors : [e]).map((x) => asProviderError(x, label));
          const error = new ProviderError([...new Set(errs.map((x) => x.message))].join("; "), errs[0]!.kind);
          // a rejected key or request won't improve; with another provider to go to, a failed round moves on at once (a stalled
          // one already cost up to a minute) and the backoff rounds are only for a provider that has no alternative
          if (attempt >= MAX_RETRIES || next || error.kind === "auth" || error.kind === "bad") throw error;
          log(`${label} failed (${error.message.slice(0, LOG_TEXT)}), retrying`);
          continue;
        }
        try { return parse(text); } catch (e) {
          const error = asProviderError(e, label);
          if (attempt >= MAX_RETRIES || next || unusable++) throw error;
          log(`${label} reply unusable (${error.message.slice(0, LOG_TEXT)}), asking once more`);
        }
      }
    } catch (e) {
      const error = e as ProviderError;
      failures.push(error.message);
      kind = error.kind;
      if (error.kind === "bad" || !next) break;
      log(`${label}: ${error.kind}; trying ${PROVIDERS[next].label}`);
    }
  }
  throw new ProviderError(failures.join("; "), kind);
}

/** Limit of the options page's Test call (it has no retry or hedge). A size bound for a tiny request, never measured. Test: test/rules-behaviour.test.ts "the Test button gives up after 30 s". */
const PING_LIMIT = 30_000;
/** The Test button: one tiny translation with exactly this provider (no hedge, retry or fallback). */
export async function ping(s: Settings, id: ProviderId): Promise<{ ms: number; text: string }> {
  if (!(await usable({ ...s, provider: id, fallback: false })).length) throw new Error(id === "chatgpt" ? "Sign in first" : "Enter a key first");
  const t = Date.now();
  const text = await provider(id, s.providers[id]).chat("Translate the user's Korean text into English. Reply with the translation only.", "안녕하세요", { signal: AbortSignal.timeout(PING_LIMIT) }).catch((e) => { throw asProviderError(e, PROVIDERS[id].label); });
  return { ms: Date.now() - t, text: text.trim().slice(0, LOG_TEXT) };
}
