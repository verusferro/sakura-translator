// Translation providers. Each answers `chat(system, user) → text`; `complete()` adds what every provider needs: a
// hedged duplicate for answers slow to start, retries with backoff (only when nothing else can answer), and (when enabled) fallback to the other configured providers.
// Environment-agnostic (fetch only).
// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.
import { customEndpoint, FREE_ROUTER, OPENROUTER_FREE, PROVIDERS, tryOrder, type ProviderConfig, type ProviderId, type Settings } from "./settings";

/** limit: quota/rate limit/no credit · auth: key or sign-in rejected · transient: network, timeout, 5xx · bad: the request itself is wrong (model id…) */
export type Kind = "limit" | "auth" | "transient" | "bad";
export class ProviderError extends Error {
  constructor(message: string, readonly kind: Kind, readonly status = 0) { super(message); }
}
/** `onText` (optional) runs whenever reply text arrives and asks the server to stream the reply, so `complete()` can tell a slow reply from a dead one; without it the reply is requested whole. `onOpen` runs when the server starts answering (response headers), before any text. */
export type Opts = { signal?: AbortSignal; onText?: (soFar?: string) => void; onOpen?: () => void; /** sampling temperature of the OpenAI-style providers (default 0); the others ignore it */ temperature?: number; /** JPEG images, base64 without the data: prefix; sent as image parts by the providers that take them */ images?: string[] };

const LIMIT = /quota|rate.?limit|usage_limit|limit.exceeded|resource_exhausted|too many requests|credit balance|insufficient.{0,20}(?:credit|fund|quota|balance)/i;
function kindOf(status: number, detail: string): Kind {
  if (status === 401 || (status === 400 && /valid api key|API_KEY_INVALID/i.test(detail))) return "auth"; // not tuned: HTTP status codes; Google answers a wrong key with 400
  if (status === 429 || status === 402 || (status < 500 && LIMIT.test(detail))) return "limit";
  if (status === 403) return "auth"; // not tuned: HTTP status code
  return status >= 500 || status === 408 ? "transient" : "bad";
}
/** Characters of a vendor's error text kept in a ProviderError and shown to the user: one readable message. */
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
  const hint = label === "Claude" && /credit balance/i.test(detail) ? " (claim your Max plan's monthly API credits at claude.ai under Settings, Billing, or add credits at platform.claude.com/settings/billing)"
    // not tuned: HTTP status 429. Google's 429 RESOURCE_EXHAUSTED names the quota in the body (quotaId …PerDay… / …PerMinute…), often past the 200 characters kept in `detail`
    : label === "Gemini" && status === 429 ? (/per.?day|daily/i.test(body) ? " (the Gemini daily free quota is used up; it resets at midnight Pacific time)" : /per.?minute/i.test(body) ? " (the Gemini per-minute rate limit was hit; it clears within a minute)" : " (the Gemini quota or rate limit is used up)") : "";
  return new ProviderError(`${label} HTTP ${status}: ${detail}${hint}`, kind, status);
}
const asProviderError = (e: unknown, label: string) => e instanceof ProviderError ? e : new ProviderError(`${label}: ${e instanceof Error ? e.message : e}`, "transient");

/** Hard limit of one provider request (connect, reasoning and streaming together), so a request that never ends frees its caller. */
const REQUEST_LIMIT = 60_000;
async function post(label: string, url: string, headers: Record<string, string>, body: object, o: Opts, redirect: RequestRedirect = "follow"): Promise<Response> {
  const timeout = AbortSignal.timeout(REQUEST_LIMIT);
  let r: Response;
  try {
    r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), redirect, signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout });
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
function chunks(label: string, onText: (soFar: string) => void): (e: unknown) => string | undefined {
  let text = "", refusal = "";
  const finish = () => { if (!text.trim()) throw emptyReply(label, refusal); return text.trim(); };
  return (data) => {
    if (data === "[DONE]") return finish();
    const e = data as Completion & InBody;
    if (e.error) throw bodyError(label, e.error);
    const choice = (e.data ?? e).choices?.[0];
    if (choice?.delta?.content) { text += choice.delta.content; onText(text); }
    if (choice?.delta?.refusal) refusal += choice.delta.refusal;
    if (choice?.finish_reason === "error") throw new ProviderError(`${label}: the model stopped with an error`, "transient");
    return choice?.finish_reason ? finish() : undefined;
  };
}

/** OpenAI-style chat completions (ClinePass, OpenRouter, a custom endpoint). With `onText` the reply streams; a server that ignores `stream` and answers with JSON still works (the text arrives at once). No key: no Authorization header (a local server). */
async function completions(label: string, url: string, c: ProviderConfig, system: string, user: string, extra: object, o: Opts, req: { headers?: Record<string, string>; redirect?: RequestRedirect } = {}): Promise<string> {
  const content = o.images?.length
    ? [{ type: "text", text: user }, ...o.images.map((data) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${data}` } }))]
    : user;
  const r = await post(label, url, { ...(c.key ? { Authorization: `Bearer ${c.key}` } : {}), ...(o.onText ? { Accept: "text/event-stream" } : {}), ...req.headers },
    // temperature 0: the same OCR text must give the same English on every reload, not a fresh sample
    { model: c.model, temperature: o.temperature ?? 0, ...extra, messages: [{ role: "system", content: system }, { role: "user", content }], ...(o.onText ? { stream: true } : {}) }, o, req.redirect);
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

// Optional request fields (reasoning/thinking off, temperature) that a model may refuse with HTTP 400: step down the list until one
// is accepted, and remember which, so the extra round trip happens once.
const accepted = new Map<string, number>();
async function lenient(id: string, steps: object[], send: (extra: object) => Promise<string>): Promise<string> {
  for (let i = accepted.get(id) ?? 0; ; i++) {
    try {
      const text = await send(steps[i] ?? {});
      accepted.set(id, i);
      return text;
    } catch (e) {
      if (!(e instanceof ProviderError && e.kind === "bad" && /reasoning|thinking|effort|temperature/i.test(e.message)) || i >= steps.length - 1) throw e;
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
function claudeStream(onText: (soFar: string) => void): (e: unknown) => string | undefined {
  let text = "", stop: string | undefined;
  return (data) => {
    const e = data as { type?: string; delta?: { type?: string; text?: string; stop_reason?: string }; error?: { type?: string; message?: string } };
    if (e.type === "error") throw claudeError(e.error ?? {});
    if (e.type === "content_block_delta" && e.delta?.type === "text_delta" && e.delta.text) { text += e.delta.text; onText(text); }
    else if (e.type === "message_delta") stop = e.delta?.stop_reason ?? stop;
    return e.type === "message_stop" ? claudeReply(text, stop) : undefined;
  };
}

/** Output cap of a Claude request (the API requires one; a cap, not a cost): the largest cached page reply is about 1.5k tokens, so 8192 leaves room (see `claude`). */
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
  const content = o.images?.length
    ? [{ type: "text", text: user }, ...o.images.map((data) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } }))]
    : user;
  return lenient(`claude:${c.model}`, [{ thinking: { type: "disabled" } }, { thinking: { type: "between_tools" } }, {}], async (x) => {
    const r = await post("Claude", "https://api.anthropic.com/v1/messages",
      { "x-api-key": c.key, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true", ...(o.onText ? { Accept: "text/event-stream" } : {}) },
      { model: c.model, max_tokens: CLAUDE_MAX_TOKENS, system, messages: [{ role: "user", content }], ...x, ...(o.onText ? { stream: true } : {}) }, o);
    if (o.onText && r.headers.get("content-type")?.includes("text/event-stream")) return events(r.body!, claudeStream(o.onText), "Claude");
    const body = await r.json() as { content?: { type?: string; text?: string }[]; stop_reason?: string };
    const text = claudeReply((body.content ?? []).map((b) => (b.type === "text" ? b.text ?? "" : "")).join(""), body.stop_reason);
    o.onText?.();
    return text;
  });
}

/** Gemini's native API, used only for a request with pictures: inlineData parts (OpenAI's compatible endpoint takes image_url instead). */
async function geminiNative(c: ProviderConfig, system: string, user: string, o: Opts): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(c.model)}:generateContent`;
  const r = await post("Gemini", url, { "x-goog-api-key": c.key },
    { ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      contents: [{ role: "user", parts: [{ text: user }, ...o.images!.map((data) => ({ inlineData: { mimeType: "image/jpeg", data } }))] }],
      generationConfig: { temperature: o.temperature ?? 0 } }, o);
  const body = await r.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[]; promptFeedback?: { blockReason?: string } };
  const text = (body.candidates?.[0]?.content?.parts ?? []).map((p) => p?.text ?? "").join("").trim();
  if (!text) throw emptyReply("Gemini", body.promptFeedback?.blockReason);
  o.onText?.();
  return text;
}

const OPENROUTER = "https://openrouter.ai/api/v1/chat/completions";
/**
 * OpenRouter "Free": one request to its free router (FREE_ROUTER), which picks a $0 model available now. Reasoning off with `enabled:false`
 * (an earlier free model left thinking on took 37 s for the same answers); a model that refuses the field steps down to none. The stored
 * model value `free` is not an id, so the request names the router.
 */
const openrouterFree: Chat = (c, system, user, o) => {
  return lenient("openrouter:free", [{ reasoning: { enabled: false } }, {}],
    (x) => completions("OpenRouter", OPENROUTER, { ...c, model: FREE_ROUTER }, system, user, x, o))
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
    (x) => completions("OpenCode Go", "https://opencode.ai/inference/go/openai/v1/chat/completions", c, system, user, x, o, { headers: OPENCODE_HEADERS })),
  // Gemini 3 cannot turn thinking off; "minimal" is its lowest level. A model that refuses the field steps down to none.
  gemini: (c, system, user, o) => o.images?.length ? geminiNative(c, system, user, o) : lenient(`gemini:${c.model}`, [{ reasoning_effort: "minimal" }, {}],
    (x) => completions("Gemini", "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", c, system, user, x, o)),
  // `effort:"none"` verified on the wire to give 0 reasoning tokens on DeepSeek Flash; a model that refuses it steps down to no field.
  // `require_parameters` keeps OpenRouter from picking a host that ignores it.
  openrouter: (c, system, user, o) => {
    if (c.model === OPENROUTER_FREE) return openrouterFree(c, system, user, o);
    const host = c.model === PROVIDERS.openrouter.model ? { provider: { require_parameters: true } } : {};
    return lenient(`openrouter:${c.model}`, [{ reasoning: { effort: "none" }, ...host }, host],
      (x) => completions("OpenRouter", OPENROUTER, c, system, user, x, o));
  },
  // Any OpenAI-compatible server the user names (see `customEndpoint`): no reasoning switches, and `temperature` left out for a model that refuses it
  // (some reasoning models accept only their default). A redirect is refused: a 307/308 would carry the page text to a server the user did not name.
  custom: (c, system, user, o) => lenient(`custom:${c.url}:${c.model}`, [{}, { temperature: undefined }],
    (x) => completions("Custom", customEndpoint(c.url) ?? "", c, system, user, x, o, { redirect: "error" })),
};

export const provider = (id: ProviderId, c: ProviderConfig) => ({ chat: (system: string, user: string, opts: Opts = {}) => CHAT[id](c, system, user, opts) });

const sleep = (ms: number) => { const { promise, resolve } = Promise.withResolvers<void>(); setTimeout(resolve, ms); return promise; };
/** `sleep`, but a stop signal ends the wait at once. */
const pause = async (ms: number, stop?: AbortSignal): Promise<void> => {
  if (!stop) return sleep(ms);
  if (stop.aborted) throw new ProviderError("cancelled", "transient");
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, ms), abort = () => { clearTimeout(timer); reject(new ProviderError("cancelled", "transient")); };
  stop.addEventListener("abort", abort, { once: true });
  try { await promise; } finally { stop.removeEventListener("abort", abort); }
};
/** Providers whose model takes no pictures (HTTP 400/404/415/422 saying so, not one about this picture's size or data): remembered until the browser restarts. */
const noPictures = new Set<string>();
const pictureKey = (id: ProviderId, c: ProviderConfig) => `${id}:${id === "custom" ? `${c.url}|` : ""}${c.model}`;
const pictureRefusal = (e: ProviderError) => [400, 404, 415, 422].includes(e.status) && /image|multi-?modal|vision/i.test(e.message) && /support|multi-?modal|vision|modalit/i.test(e.message) && !/dimension|size|exceed|large|decode|corrupt|format/i.test(e.message);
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
function hedged<T>(once: (signal: AbortSignal, onText: (soFar?: string) => void, onOpen: () => void) => Promise<T>, ms: number, firstText?: number, lead?: (soFar: string) => void): Promise<T> {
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
    return once(ctl[me]!.signal, (soFar) => {
      watch(STREAM_GAP);
      open = true;
      if (leader < 0) { leader = me; ctl.forEach((c, i) => i !== me && c.abort()); }
      if (soFar && leader === me) lead?.(soFar);
    }, () => { open = true; }).finally(() => clearTimeout(timer));
  };
  const run = (): Promise<T> => {
    const me = ctl.length;
    return start().catch((e) => { if (leader !== me) throw e; leader = -1; lead?.(""); return start(); });
  };
  const first = run();
  if (!Number.isFinite(ms)) return first.finally(() => ctl.forEach((c) => c.abort()));
  void first.then(() => { settled = true; }, () => { settled = true; });
  const second = Promise.race([sleep(ms), first.catch(() => undefined)]).then(() => (open || settled ? first : run()));
  return Promise.any([first, second]).finally(() => ctl.forEach((c) => c.abort()));
}

/** A duplicate request goes out only when no response headers (and no text) arrived within this time. */
const HEDGE_DELAY = 4_000;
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
 * one. `images` go along; with a `note` on them (added to `system`) they are optional: a provider that takes none is asked without, and so is one whose
 * reply with them failed. Throws a ProviderError whose message names every provider that failed. `lead` hears the reply so far each time text arrives, and "" when the reply it was hearing failed (another may start); what it throws is its own problem.
 */
export async function complete<T>(s: Settings, system: string, user: string, parse: (text: string) => T, log: (msg: string) => void = () => {}, temperature?: number, lead?: (soFar: string) => void, images?: string[], stop?: AbortSignal, note?: string): Promise<T> {
  const ids = tryOrder(s);
  if (!ids.length) throw new ProviderError(`${PROVIDERS[s.provider].label} isn't set up: open the extension's options`, "auth");
  const failures: string[] = [];
  let heard = 0;
  // text shorter than before is another reply (a provider asked again without a field it refused), whoever restarted it
  const hear = lead && ((soFar: string) => { try { if (soFar && soFar.length < heard) lead(""); heard = soFar.length; lead(soFar); } catch (e) { log(`listener failed: ${e instanceof Error ? e.message : e}`); } });
  let kind: Kind = "bad";
  for (const [i, id] of ids.entries()) {
    const label = PROVIDERS[id].label, next = ids[i + 1], c = s.providers[id], takes = !(id === "openrouter" && (c.model === OPENROUTER_FREE || c.model === FREE_ROUTER)) && !noPictures.has(pictureKey(id, c));
    if (images?.length && !takes && !note) { failures.push(`${label}: takes no pictures`); continue; }
    let pictures = !!images?.length && takes;
    // Only a request nobody has answered yet gets a duplicate. Headers come in 0.9-2.1 s from DeepSeek (an early role chunk, then 7-25 s of
    // silent reasoning) and in 1.6-2.5 s from qwen (opened at its first token), so 4 s leaves both alone.
    // An OpenRouter Free or Gemini duplicate spends the daily free quota (OpenRouter's 50 a day; Gemini's 500 a day on its free tier), and a custom
    // (often local) server may take longer than that just to load its model, where a duplicate only doubles its load: never send one.
    const noDuplicate = (id === "openrouter" && c.model === OPENROUTER_FREE) || id === "gemini" || id === "custom";
    const once = (signal: AbortSignal, onText: (soFar?: string) => void, onOpen: () => void) => provider(id, c).chat(pictures && note ? system + note : system, user, {
      signal: stop ? AbortSignal.any([stop, signal]) : signal, onOpen, temperature, onText, ...(pictures && { images }),
    }).catch((e) => { throw asProviderError(e, label); });
    try {
      for (let attempt = 0, unusable = 0; ; attempt++) {
        if (stop?.aborted) throw new ProviderError(`${label}: cancelled`, "transient");
        if (attempt) await pause(BACKOFF * 2 ** attempt, stop);
        let text: string;
        try { text = await hedged(once, pictures || noDuplicate ? Infinity : HEDGE_DELAY, next ? FIRST_TEXT : undefined, hear); } catch (e) {
          hear?.("");
          const errs = (e instanceof AggregateError ? e.errors : [e]).map((x) => asProviderError(x, label));
          const error = new ProviderError([...new Set(errs.map((x) => x.message))].join("; "), errs[0]!.kind, errs[0]!.status);
          if (stop?.aborted) throw error;
          if (pictures && note && error.kind !== "auth") {
            if (pictureRefusal(error)) noPictures.add(pictureKey(id, c));
            log(`${label} failed with pictures (${error.message.slice(0, LOG_TEXT)}), asking without`);
            pictures = false;
            if (error.kind !== "limit") { attempt = -1; continue; } // a limit waits its turn below, or moves on
          }
          // a rejected key or request won't improve; with another provider to go to, a failed round moves on at once (a stalled
          // one already cost up to a minute) and the backoff rounds are only for a provider that has no alternative
          if (attempt >= MAX_RETRIES || next || error.kind === "auth" || error.kind === "bad") throw error;
          log(`${label} failed (${error.message.slice(0, LOG_TEXT)}), retrying`);
          continue;
        }
        try { return parse(text); } catch (e) {
          hear?.("");
          const error = asProviderError(e, label);
          if (pictures && note) { log(`${label} reply with pictures unusable (${error.message.slice(0, LOG_TEXT)}), asking without`); pictures = false; attempt = -1; continue; }
          if (attempt >= MAX_RETRIES || next || unusable++) throw error;
          log(`${label} reply unusable (${error.message.slice(0, LOG_TEXT)}), asking once more`);
        }
      }
    } catch (e) {
      const error = e as ProviderError;
      failures.push(error.message);
      kind = error.kind;
      const refused = pictures && pictureRefusal(error);
      if (refused) noPictures.add(pictureKey(id, c));
      if (stop?.aborted || (error.kind === "bad" && !refused) || !next) break;
      log(`${label}: ${error.kind}; trying ${PROVIDERS[next].label}`);
    }
  }
  throw new ProviderError(failures.join("; "), kind);
}

/** Limit of the options page's Test call (it has no retry or hedge). A size bound for a tiny request, never measured. Test: test/rules-behaviour.test.ts "the Test button gives up after 30 s". */
const PING_LIMIT = 30_000;
/** The Test button: one tiny translation with exactly this provider (no hedge, retry or fallback). */
export async function ping(s: Settings, id: ProviderId): Promise<{ ms: number; text: string }> {
  if (!tryOrder({ ...s, provider: id, fallback: false }).length) throw new Error(id === "custom" ? "Enter the server address and the model first" : "Enter a key first");
  const t = Date.now();
  const text = await provider(id, s.providers[id]).chat("Translate the user's Korean text into English. Reply with the translation only.", "안녕하세요", { signal: AbortSignal.timeout(PING_LIMIT) }).catch((e) => { throw asProviderError(e, PROVIDERS[id].label); });
  return { ms: Date.now() - t, text: text.trim().slice(0, LOG_TEXT) };
}
