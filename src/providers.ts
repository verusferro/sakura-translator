// Translation providers. Each answers `chat(system, user) → text`; `complete()` adds what every provider needs: a
// hedged duplicate for answers slow to start, retries with backoff (only when nothing else can answer), and (when enabled) fallback to the other configured providers.
// Environment-agnostic (fetch only), except chatgpt, which reads its tokens through ./chatgpt.
import { accessToken, SignedOut, status as chatgptStatus } from "./chatgpt";
import { PROVIDER_IDS, PROVIDERS, type ProviderConfig, type ProviderId, type Settings } from "./settings";

/** limit: quota/rate limit/no credit · auth: key or sign-in rejected · transient: network, timeout, 5xx · bad: the request itself is wrong (model id…) */
export type Kind = "limit" | "auth" | "transient" | "bad";
export class ProviderError extends Error {
  constructor(message: string, readonly kind: Kind, readonly status = 0) { super(message); }
}
/** `onText` (optional) receives the reply's text so far, again and again as it streams in; without it the reply is requested whole. `onOpen` runs when the server starts answering (response headers), before any text. */
export type Opts = { signal?: AbortSignal; onText?: (text: string) => void; onOpen?: () => void };
export interface Provider { chat(system: string, user: string, opts?: Opts): Promise<string> }

const LIMIT = /quota|rate.?limit|usage_limit|limit.exceeded|resource_exhausted|too many requests|credit balance|insufficient.{0,20}(?:credit|fund|quota|balance)/i;
function kindOf(status: number, detail: string): Kind {
  if (status === 401) return "auth";
  if (status === 429 || status === 402 || (status < 500 && LIMIT.test(detail))) return "limit";
  if (status === 403) return "auth";
  return status >= 500 || status === 408 ? "transient" : "bad";
}
/** Error bodies differ per vendor ({error:{message}}, {detail}, [{error:{status}}]): keep every readable field. */
function httpError(label: string, status: number, body: string): ProviderError {
  let detail = body;
  try {
    const j = JSON.parse(body);
    const e = (Array.isArray(j) ? j[0] : j)?.error ?? j;
    detail = [e?.code, e?.type, e?.status, e?.message ?? e?.detail ?? j?.detail, e?.param].filter((x) => typeof x === "string" && x).join(" ") || body;
  } catch { /* not JSON: the raw text is the detail */ }
  detail = detail.slice(0, 200);
  const kind = kindOf(status, detail);
  const hint = /usage_limit/.test(detail) ? " (see chatgpt.com/settings/usage)" : "";
  return new ProviderError(`${label} HTTP ${status}: ${detail}${hint}`, kind, status);
}
const asProviderError = (e: unknown, label: string) => e instanceof ProviderError ? e : new ProviderError(`${label}: ${e instanceof Error ? e.message : e}`, "transient");

async function post(label: string, url: string, headers: Record<string, string>, body: object, o: Opts): Promise<Response> {
  const timeout = AbortSignal.timeout(60_000);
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
  return httpError(label, code >= 400 ? code : 502, JSON.stringify({ error }));
}
const emptyReply = (label: string, why?: string | null) => new ProviderError(`${label}: ${why || "empty response"}`, "transient");

/** Chat-completions stream events → the reply, complete at `finish_reason` or `[DONE]`. */
function chunks(label: string, onText: (text: string) => void): (e: unknown) => string | undefined {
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

/** OpenAI-style chat completions (ClinePass, OpenRouter). With `onText` the reply streams; a server that ignores `stream` and answers with JSON still works (the text arrives at once). */
async function completions(label: string, url: string, c: ProviderConfig, system: string, user: string, extra: object, o: Opts): Promise<string> {
  const r = await post(label, url, { Authorization: `Bearer ${c.key}`, ...(o.onText ? { Accept: "text/event-stream" } : {}) },
    { model: c.model, temperature: 0.2, ...extra, messages: [{ role: "system", content: system }, { role: "user", content: user }], ...(o.onText ? { stream: true } : {}) }, o);
  if (o.onText && r.headers.get("content-type")?.includes("text/event-stream")) return events(r.body!, chunks(label, o.onText), label);
  // Cline wraps the completion as {data: …}; the others return it bare.
  const body = await r.json() as Completion & InBody;
  if (body.error) throw bodyError(label, body.error);
  const msg = (body.data ?? body).choices?.[0]?.message;
  const text = (msg?.content ?? "").trim();
  if (!text) throw emptyReply(label, msg?.refusal);
  o.onText?.(text);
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
function responses(onText?: (text: string) => void): (e: unknown) => string | undefined {
  let text = "", refusal = "";
  const fail = (detail: string) => new ProviderError(`ChatGPT: ${detail}`, LIMIT.test(detail) ? "limit" : "transient");
  return (data) => {
    if (data === "[DONE]") return undefined;
    const e = data as { type: string; delta?: string; refusal?: string; code?: string; message?: string; response?: { error?: { code?: string; message?: string } } };
    if (e.type === "response.output_text.delta") { text += e.delta ?? ""; onText?.(text); }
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

const signedIn = (force: boolean) => accessToken(force).catch((e) => { throw e instanceof SignedOut ? new ProviderError(e.message, "auth") : e; });

type Chat = (c: ProviderConfig, system: string, user: string, o: Opts) => Promise<string>;
const CHAT: Record<ProviderId, Chat> = {
  // `reasoning.enabled:false` only hides the thinking text on deepseek-v4.1-flash (751 of 931 output tokens were reasoning, 7 s before the first
  // text); qwen3.7-plus accepts it and does not reason at all. Kept for models that honour it.
  clinepass: (c, system, user, o) => completions("ClinePass", "https://api.cline.bot/api/v1/chat/completions", c, system, user, { reasoning: { enabled: false } }, o),
  openrouter: (c, system, user, o) => lenient(`openrouter:${c.model}`, [{ reasoning: { enabled: false } }, {}],
    (x) => completions("OpenRouter", "https://openrouter.ai/api/v1/chat/completions", c, system, user, x, o)),
  // ChatGPT plan route (preview): store:false and stream:true are required; effort `none` may be refused → minimal → default
  chatgpt: (c, system, user, o) => lenient(`chatgpt:${c.model}`, [{ reasoning: { effort: "none" } }, { reasoning: { effort: "minimal" } }, {}], async (x) => {
    const call = async (force: boolean) => {
      const r = await post("ChatGPT", "https://api.openai.com/v1/responses", { Authorization: `Bearer ${await signedIn(force)}`, Accept: "text/event-stream" },
        { model: c.model, instructions: system, input: [{ role: "user", content: user }], store: false, stream: true, ...x }, o);
      return events(r.body!, responses(o.onText), "ChatGPT");
    };
    try { return await call(false); } catch (e) {
      if (e instanceof ProviderError && e.status === 401) return call(true); // the token was revoked or rotated: refresh once
      throw e;
    }
  }),
};

export const provider = (id: ProviderId, c: ProviderConfig): Provider => ({ chat: (system, user, opts = {}) => CHAT[id](c, system, user, opts) });

/** Providers a translation may use, in order: the default if set up, then (fallback on) the other set-up ones. */
export async function usable(s: Settings): Promise<ProviderId[]> {
  const ids = s.fallback ? [s.provider, ...PROVIDER_IDS.filter((id) => id !== s.provider)] : [s.provider];
  const signedInChatgpt = ids.includes("chatgpt") && (await chatgptStatus()).signedIn;
  return ids.filter((id) => (id === "chatgpt" ? signedInChatgpt : s.providers[id].key !== ""));
}

const sleep = (ms: number) => { const { promise, resolve } = Promise.withResolvers<void>(); setTimeout(resolve, ms); return promise; };
/** Longest silence tolerated once a reply has started streaming (healthy streams pause for well under a second). */
export const STREAM_GAP = 15_000;
/** Longest silence before the first text when another provider can take over. Only reasoning models are ever this slow (qwen3.7-plus
 * starts in under 3 s): ClinePass DeepSeek's hidden reasoning takes 7-25 s typically, 30 s+ for a few percent of pages (97 cached replies)
 * and for some inputs never ends; retrying the same provider would only repeat it. */
export const FIRST_TEXT = 30_000;

/**
 * Run `once`; if the server hasn't started answering (no response headers, no text) after `ms`, run it again and take the
 * first answer; the loser is aborted. An attempt that fails before it ever produced text (HTTP error, network, timeout)
 * fails the round at once, without a duplicate: whether to retry or move on is the caller's. Streaming: the attempt that
 * produces text first is the only one whose text goes to `onText`, and the others are aborted at once; if it then fails,
 * the next attempt starts immediately (it has proven the provider alive; `onStart` tells the consumer to discard what it had).
 * Streaming attempts are also cut when silent: for `firstText` ms before their first text (if given), then for STREAM_GAP
 * between texts; the request's own 60 s limit still bounds the whole reply.
 */
function hedged<T>(once: (signal: AbortSignal, onText: (text: string) => void, onOpen: () => void) => Promise<T>, ms: number, onText?: (text: string) => void, onStart?: () => void, firstText?: number): Promise<T> {
  const ctl: AbortController[] = [];
  let leader = -1, settled = false, open = false;
  const start = () => {
    const me = ctl.push(new AbortController()) - 1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const watch = (quiet?: number) => {
      clearTimeout(timer);
      if (onText && quiet) timer = setTimeout(() => ctl[me]!.abort(new Error(`no text for ${quiet / 1000} s`)), quiet);
    };
    watch(firstText);
    return once(ctl[me]!.signal, (text) => {
      watch(STREAM_GAP);
      open = true;
      if (leader < 0) { leader = me; ctl.forEach((c, i) => i !== me && c.abort()); onStart?.(); }
      if (leader === me) onText?.(text);
    }, () => { open = true; }).finally(() => clearTimeout(timer));
  };
  const run = (): Promise<T> => {
    const me = ctl.length;
    return start().catch((e) => { if (leader !== me) throw e; leader = -1; return start(); });
  };
  const first = run();
  void first.then(() => { settled = true; }, () => { settled = true; });
  const second = Promise.race([sleep(ms), first.catch(() => undefined)]).then(() => (open || settled ? first : run()));
  return Promise.any([first, second]).finally(() => ctl.forEach((c) => c.abort()));
}

/**
 * One translation call with the default provider, then the others if `fallback` is on. `parse` turns the reply into the
 * result and runs inside the retry, so an unusable reply is retried like a network error. Throws a ProviderError whose
 * message names every provider that failed. `onText` receives the reply so far while it streams; it starts over from
 * the beginning whenever an attempt is retried or falls back, so a consumer that acts on partial text must tolerate the
 * same text again. `onStart` runs before the first text of each winning attempt, so consumers can discard uncommitted items.
 */
export async function complete<T>(s: Settings, system: string, user: string, parse: (text: string) => T, log: (msg: string) => void = () => {}, onText?: (text: string) => void, onStart?: () => void): Promise<T> {
  const ids = await usable(s);
  if (!ids.length) throw new ProviderError(`${PROVIDERS[s.provider].label} isn't set up: open the extension's options`, "auth");
  const failures: string[] = [];
  let kind: Kind = "bad";
  for (const [i, id] of ids.entries()) {
    const label = PROVIDERS[id].label, next = ids[i + 1];
    // Only a request nobody has answered yet gets a duplicate. Headers come in 0.9-2.1 s from DeepSeek (an early role chunk, then 7-25 s of
    // silent reasoning) and in 1.6-2.5 s from qwen (opened at its first token), so 4 s leaves both alone. A ChatGPT duplicate spends plan usage: wait longer.
    const hedge = id === "chatgpt" ? 6_000 : 4_000;
    const once = (signal: AbortSignal, text: (t: string) => void, onOpen: () => void) => provider(id, s.providers[id]).chat(system, user, { signal, onText: onText && text, onOpen }).then(parse).catch((e) => { throw asProviderError(e, label); });
    try {
      for (let attempt = 0; ; attempt++) {
        if (attempt) await sleep(2_000 * 2 ** attempt);
        try { return await hedged(once, hedge, onText, onStart, next ? FIRST_TEXT : undefined); } catch (e) {
          const errs = (e instanceof AggregateError ? e.errors : [e]).map((x) => asProviderError(x, label));
          const error = new ProviderError([...new Set(errs.map((x) => x.message))].join("; "), errs[0]!.kind);
          // a rejected key or request won't improve; with another provider to go to, a failed round moves on at once (a stalled
          // one already cost up to a minute) and the backoff rounds are only for a provider that has no alternative
          if (attempt >= 3 || next || error.kind === "auth" || error.kind === "bad") throw error;
          log(`${label} failed (${error.message.slice(0, 80)}), retrying`);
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

/** The Test button: one tiny translation with exactly this provider (no hedge, retry or fallback). */
export async function ping(s: Settings, id: ProviderId): Promise<{ ms: number; text: string }> {
  if (!(await usable({ ...s, provider: id, fallback: false })).length) throw new Error(id === "chatgpt" ? "Sign in first" : "Enter a key first");
  const t = Date.now();
  const text = await provider(id, s.providers[id]).chat("Translate the user's Korean text into English. Reply with the translation only.", "안녕하세요", { signal: AbortSignal.timeout(30_000) }).catch((e) => { throw asProviderError(e, PROVIDERS[id].label); });
  return { ms: Date.now() - t, text: text.trim().slice(0, 80) };
}
