// Translation providers. Each answers `chat(system, user) → text`; `complete()` adds what every provider needs: a
// hedged duplicate for slow answers, retries with backoff, and (when enabled) fallback to the other configured providers.
// Environment-agnostic (fetch only), except chatgpt, which reads its tokens through ./chatgpt.
import { accessToken, SignedOut, status as chatgptStatus } from "./chatgpt";
import { PROVIDER_IDS, PROVIDERS, type ProviderConfig, type ProviderId, type Settings } from "./settings";

/** limit: quota/rate limit/no credit · auth: key or sign-in rejected · transient: network, timeout, 5xx · bad: the request itself is wrong (model id…) */
export type Kind = "limit" | "auth" | "transient" | "bad";
export class ProviderError extends Error {
  constructor(message: string, readonly kind: Kind, readonly status = 0) { super(message); }
}
export interface Provider { chat(system: string, user: string, opts?: { signal?: AbortSignal }): Promise<string> }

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

async function post(label: string, url: string, headers: Record<string, string>, body: object, signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(60_000);
  let r: Response;
  try {
    r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (e) { throw asProviderError(e, label); }
  if (!r.ok) throw httpError(label, r.status, await r.text().catch(() => ""));
  return r;
}

type Completion = { choices?: { message?: { content?: string; refusal?: string } }[] };
/** OpenAI-style chat completions (ClinePass, OpenRouter). */
async function completions(label: string, url: string, c: ProviderConfig, system: string, user: string, extra: object, signal?: AbortSignal): Promise<string> {
  const r = await post(label, url, { Authorization: `Bearer ${c.key}` }, { model: c.model, temperature: 0.2, ...extra, messages: [{ role: "system", content: system }, { role: "user", content: user }] }, signal);
  // Cline wraps the completion as {data: …}; the others return it bare. Errors may arrive inside a 200.
  const body = await r.json() as Completion & { data?: Completion; error?: { code?: number | string; message?: string } };
  if (body.error) {
    const code = Number(body.error.code);
    throw httpError(label, code >= 400 ? code : 502, JSON.stringify({ error: body.error }));
  }
  const msg = (body.data ?? body).choices?.[0]?.message;
  const text = (msg?.content ?? "").trim();
  if (!text) throw new ProviderError(`${label}: ${msg?.refusal || "empty response"}`, "transient");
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

/** Responses API stream: success only after `response.completed`; a stream that ends any other way is a failure. */
async function collect(body: ReadableStream<Uint8Array>): Promise<string> {
  const reader = body.getReader(), decoder = new TextDecoder();
  let buffer = "", text = "", refusal = "";
  const fail = (detail: string) => new ProviderError(`ChatGPT: ${detail}`, LIMIT.test(detail) ? "limit" : "transient");
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw fail("stream ended before the response completed");
      buffer += decoder.decode(value, { stream: true });
      for (let i = buffer.search(/\r?\n\r?\n/); i >= 0; i = buffer.search(/\r?\n\r?\n/)) {
        const block = buffer.slice(0, i);
        buffer = buffer.slice(i).replace(/^\r?\n\r?\n/, "");
        const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
        if (!data || data === "[DONE]") continue;
        const e = JSON.parse(data) as { type: string; delta?: string; refusal?: string; code?: string; message?: string; response?: { error?: { code?: string; message?: string } } };
        if (e.type === "response.output_text.delta") text += e.delta ?? "";
        else if (e.type === "response.refusal.delta") refusal += e.delta ?? "";
        else if (e.type === "response.refusal.done" && e.refusal) refusal ||= e.refusal;
        else if (e.type === "response.completed") {
          if (!text.trim()) throw fail(refusal.trim() || "empty response");
          return text;
        }
        else if (e.type === "response.failed") throw fail(`${e.response?.error?.code ?? "response failed"} ${e.response?.error?.message ?? ""}`.trim());
        else if (e.type === "error") throw fail(`${e.code ?? "error"} ${e.message ?? ""}`.trim());
        else if (e.type === "response.incomplete") throw fail("response incomplete");
      }
    }
  } finally { void reader.cancel().catch(() => undefined); }
}

const signedIn = (force: boolean) => accessToken(force).catch((e) => { throw e instanceof SignedOut ? new ProviderError(e.message, "auth") : e; });

type Chat = (c: ProviderConfig, system: string, user: string, signal?: AbortSignal) => Promise<string>;
const CHAT: Record<ProviderId, Chat> = {
  // reasoning off: DeepSeek spent ~480 of ~560 output tokens thinking (1.7–5.2 s → 1.2–1.6 s)
  clinepass: (c, system, user, signal) => completions("ClinePass", "https://api.cline.bot/api/v1/chat/completions", c, system, user, { reasoning: { enabled: false } }, signal),
  openrouter: (c, system, user, signal) => lenient(`openrouter:${c.model}`, [{ reasoning: { enabled: false } }, {}],
    (x) => completions("OpenRouter", "https://openrouter.ai/api/v1/chat/completions", c, system, user, x, signal)),
  // ChatGPT plan route (preview): store:false and stream:true are required; effort `none` may be refused → minimal → default
  chatgpt: (c, system, user, signal) => lenient(`chatgpt:${c.model}`, [{ reasoning: { effort: "none" } }, { reasoning: { effort: "minimal" } }, {}], async (x) => {
    const call = async (force: boolean) => {
      const r = await post("ChatGPT", "https://api.openai.com/v1/responses", { Authorization: `Bearer ${await signedIn(force)}`, Accept: "text/event-stream" },
        { model: c.model, instructions: system, input: [{ role: "user", content: user }], store: false, stream: true, ...x }, signal);
      return collect(r.body!);
    };
    try { return await call(false); } catch (e) {
      if (e instanceof ProviderError && e.status === 401) return call(true); // the token was revoked or rotated: refresh once
      throw e;
    }
  }),
};

export const provider = (id: ProviderId, c: ProviderConfig): Provider => ({ chat: (system, user, opts) => CHAT[id](c, system, user, opts?.signal) });

/** Providers a translation may use, in order: the default if set up, then (fallback on) the other set-up ones. */
export async function usable(s: Settings): Promise<ProviderId[]> {
  const ids = s.fallback ? [s.provider, ...PROVIDER_IDS.filter((id) => id !== s.provider)] : [s.provider];
  const signedInChatgpt = ids.includes("chatgpt") && (await chatgptStatus()).signedIn;
  return ids.filter((id) => (id === "chatgpt" ? signedInChatgpt : s.providers[id].key !== ""));
}

/** Run `once`; if it hasn't answered after `ms` (or failed sooner), run it again and take the first answer; the loser is aborted. */
function hedged<T>(once: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const a = new AbortController(), b = new AbortController();
  let answered = false;
  const first = once(a.signal).then((x) => { answered = true; return x; });
  const second = Promise.race([new Promise((res) => setTimeout(res, ms)), first.catch(() => undefined)]).then(() => (answered ? first : once(b.signal)));
  return Promise.any([first, second]).finally(() => { a.abort(); b.abort(); });
}

/**
 * One translation call with the default provider, then the others if `fallback` is on. `parse` turns the reply into the
 * result and runs inside the retry, so an unusable reply is retried like a network error. Throws a ProviderError whose
 * message names every provider that failed.
 */
export async function complete<T>(s: Settings, system: string, user: string, parse: (text: string) => T, log: (msg: string) => void = () => {}): Promise<T> {
  const ids = await usable(s);
  if (!ids.length) throw new ProviderError(`${PROVIDERS[s.provider].label} isn't set up: open the extension's options`, "auth");
  const failures: string[] = [];
  let kind: Kind = "bad";
  for (const [i, id] of ids.entries()) {
    const label = PROVIDERS[id].label, next = ids[i + 1];
    // usually 1.2–1.6 s, but one page waited 4.2 s: a duplicate takes the tail off. A ChatGPT duplicate spends plan usage: wait longer.
    const hedge = id === "chatgpt" ? 6_000 : 2_500;
    const once = (signal: AbortSignal) => provider(id, s.providers[id]).chat(system, user, { signal }).then(parse).catch((e) => { throw asProviderError(e, label); });
    try {
      for (let attempt = 0; ; attempt++) {
        if (attempt) await new Promise((res) => setTimeout(res, 2_000 * 2 ** attempt));
        try { return await hedged(once, hedge); } catch (e) {
          const errs = (e instanceof AggregateError ? e.errors : [e]).map((x) => asProviderError(x, label));
          const error = new ProviderError([...new Set(errs.map((x) => x.message))].join("; "), errs[0]!.kind);
          // a rejected key or request won't improve; a confirmed limit only waits when there is nowhere else to go
          if (attempt >= 3 || error.kind === "auth" || error.kind === "bad" || (error.kind === "limit" && next)) throw error;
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
