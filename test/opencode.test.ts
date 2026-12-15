import { expect, test } from "bun:test";
import { complete } from "../src/providers";
import { normalize } from "../src/settings";

const configured = (model?: string) => normalize({ provider: "opencode", fallback: false, providers: { opencode: { key: "oc_sk_fixture", ...(model && { model }) } } });
const reply = JSON.stringify({ items: [{ id: 1, kind: "speech", en: "Whoa." }], glossary_add: {} });

test("OpenCode Go posts to the Go chat endpoint with the key, a named user agent and one stable session id", async () => {
  const real = globalThis.fetch;
  const calls: { url: string; body: Record<string, unknown>; h: Headers }[] = [];
  globalThis.fetch = (async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)), h: new Headers(init?.headers) });
    return Response.json({ choices: [{ message: { content: reply } }] });
  }) as typeof fetch;
  try {
    for (let i = 0; i < 2; i++) expect((await complete(configured(), "translate", "ふい", JSON.parse)).items[0].en).toBe("Whoa.");
    expect(calls[0]!.url).toBe("https://opencode.ai/inference/go/openai/v1/chat/completions");
    expect(calls[0]!.h.get("Authorization")).toBe("Bearer oc_sk_fixture");
    expect(calls[0]!.h.get("User-Agent")).toMatch(/^sakura-translator\//);
    expect(calls[0]!.h.get("x-opencode-session")).toMatch(/^ses_\w+$/);
    expect(calls[1]!.h.get("x-opencode-session")).toBe(calls[0]!.h.get("x-opencode-session"));
    expect(calls[0]!.body.model).toBe("deepseek-v4.1-flash");
    expect(calls[0]!.body.reasoning_effort).toBe("none");
  } finally { globalThis.fetch = real; }
});

test("OpenCode Go steps reasoning down to 'low' when a model refuses 'none', and remembers it", async () => {
  const real = globalThis.fetch;
  const efforts: unknown[] = [];
  globalThis.fetch = (async (_url, init) => {
    const effort = JSON.parse(String(init?.body)).reasoning_effort;
    efforts.push(effort);
    return effort === "none"
      ? Response.json({ error: { message: "reasoning_effort 'none' is not supported; use low, high or max" } }, { status: 400 })
      : Response.json({ choices: [{ message: { content: reply } }] });
  }) as typeof fetch;
  try {
    const s = configured("deepseek-v4.1-flash-fast");
    await complete(s, "translate", "ふい", JSON.parse);
    await complete(s, "translate", "ふい", JSON.parse);
    expect(efforts).toEqual(["none", "low", "low"]);
  } finally { globalThis.fetch = real; }
});
