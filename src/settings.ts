// Build-time constants: your .env keys when built with BAKE_KEYS=1 (personal builds only), else empty strings; and whether
// this build bundles Wild Words (PERSONAL_BUILD=1 with your own fonts/WildWords-Roman.ttf), decided in build.ts.
declare const __BAKED_KEYS__: { orKey: string; clineKey: string };
declare const __WILD_WORDS__: boolean;
const baked = typeof __BAKED_KEYS__ === "undefined" ? { orKey: "", clineKey: "" } : __BAKED_KEYS__;
const wildWords = typeof __WILD_WORDS__ !== "undefined" && __WILD_WORDS__;

/** Listed in the options order, which is also the order `fallback` tries them: plan/free first, pay-per-token last. `claude` sits after clinepass:
 * a Max plan's monthly API credits are already paid for (spent by any key of the linked Console organization), so they are used before pay-per-token OpenRouter/RunInfra. */
export const PROVIDER_IDS = ["chatgpt", "clinepass", "claude", "openrouter", "runinfra"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];
/** @font-face names → file under fonts/. AnimeAce and WildWords are commercial: only a PERSONAL_BUILD=1 build with your own copy has them (see build.ts). */
// Bubblegum Sans draws "~" as a hyphen-like dash, so its range stops short of it and "~" comes from the next face in the stack.
export const FACES: Record<string, { file: string; weight: number; range?: string }> = {
  TLCN: { file: "ComicNeue-Bold.woff2", weight: 700 }, TLBG: { file: "BubblegumSans-Regular.woff2", weight: 400, range: "U+0-7D,U+7F-10FFFF" },
  TLBO: { file: "Boogaloo-Regular.woff2", weight: 400 }, TLPH: { file: "PatrickHand-Regular.woff2", weight: 400 },
  TLAA: { file: "AnimeAce-Regular.ttf", weight: 400 }, TLWW: { file: "WildWords-Roman.ttf", weight: 400 },
};
export const faceCss = (name: string, url: string) => `@font-face{font-family:${name};font-weight:${FACES[name]!.weight};src:url(${url});${FACES[name]!.range ? `unicode-range:${FACES[name]!.range}` : ""}}`;
/**
 * Lettering fonts. `stack` is tried in order, so the personal-only faces fall back to a bundled one. `lh` is the line-height ratio
 * the layout breaks lines for. scanlation = the look of the official English release (Blambot Anime Ace, ALL CAPS); its fallback
 * is Bubblegum Sans, the closest free (OFL) face we tested. Wild Words' lowercase letters are alternate capital glyphs, so
 * `caps` is false for it: the translation is set as written, never forced to uppercase.
 * Leading: an all-caps face sets its lines a letterer's distance apart, its measured cap height (canvas `actualBoundingBoxAscent`
 * of "H": Wild Words 0.82 em, Boogaloo 0.73, Patrick Hand 0.66) plus 0.17 em, so the visible lines fill the room the layout gives
 * them; the CSS line box does not matter for ink. Official look (Anime Ace, not bundled, so unmeasured) and Comic Neue (lowercase
 * with descenders) keep the looser 1.05 and 1.1.
 */
export const FONTS = {
  scanlation: { label: "Official look", stack: "TLAA,TLBG,TLPH", caps: true, weight: 400, lh: 1.05 },
  boogaloo: { label: "Boogaloo, ALL CAPS", stack: "TLBO", caps: true, weight: 400, lh: 0.9 },
  patrick: { label: "Patrick Hand, ALL CAPS", stack: "TLPH", caps: true, weight: 400, lh: 0.83 },
  comic: { label: "Comic Neue Bold", stack: "TLCN", caps: false, weight: 700, lh: 1.1 },
  wildwords: { label: "Wild Words", stack: "TLWW", caps: false, weight: 400, lh: 0.99 },
} as const;
export type FontId = keyof typeof FONTS;
/** The fonts this build offers: Wild Words only when it is bundled (its stack has no fallback, so it can never render as lowercase Bubblegum Sans). */
export const FONT_IDS = (Object.keys(FONTS) as FontId[]).filter((id) => id !== "wildwords" || wildWords);

export type ProviderConfig = { key: string; model: string };
/**
 * Bumped whenever a provider's default model changes. REPLACED maps each retired default to the REV that replaced it: settings saved
 * under an older REV that still hold it move to the current default; a model chosen at or after that REV stays. Swapping a default: add
 * the old one with the new REV, bump REV, change `PROVIDERS[id].model`.
 */
const REV = 3;
const REPLACED: Partial<Record<ProviderId, Record<string, number>>> = { clinepass: { "cline-pass/deepseek-v4.1-flash": 2 }, openrouter: { "deepseek/deepseek-v4.1-flash": 3 } };
export type Settings = {
  /** the provider every translation starts with */
  provider: ProviderId;
  /** when the default fails (limit, quota, auth, network), try the other configured providers in PROVIDER_IDS order */
  fallback: boolean;
  /** lettering font (read by the content script) */
  font: FontId;
  /** opt-in: re-read weakly recognized vertical Japanese bubbles with manga-ocr (a 117 MB model downloaded on first use, see manga-ocr.ts) */
  betterJapaneseOcr: boolean;
  /** opt-in, needs betterJapaneseOcr: read EVERY vertical Japanese bubble with manga-ocr first, keeping PP-OCR's reading only when manga-ocr is unsure */
  bestJapaneseOcr: boolean;
  /** opt-in: erase text over art with LaMa (a ~60 MB model downloaded on first use) instead of AOT */
  betterErase: boolean;
  /** pages pre-translated ahead of the one being read (0 = none), see `aheadOf` */
  ahead: number;
  /** shows the glossary button on pages (read by the content script from its own storage key `editGlossary`) */
  editGlossary: boolean;
  /** `key` is unused for chatgpt: its tokens come from "Sign in with ChatGPT" and live under the `chatgpt` storage key */
  providers: Record<ProviderId, ProviderConfig>;
  /** the REV these settings were normalized under */
  rev: number;
};

/**
 * OpenRouter's "Free" menu entry: stored as this one model value, sent as the FREE_MODELS fallback list (providers.ts), and expanded in
 * `modelTag`, so changing the list changes the cache key. Primary first, then the two automatic fallbacks; every entry MUST be `:free`
 * (OpenRouter bills a fallback to a paid model at its own price). Chosen from the 15 free models tried on 2026-10-25 (PLAN.md §3.5).
 */
export const OPENROUTER_FREE = "free";
export const FREE_MODELS = ["nvidia/nemotron-3-ultra-550b-a55b:free", "nvidia/nemotron-3.5-super-vl:free", "dots-studio/dots-3-note-preview:free"] as const;

type Info = { label: string; model: string; models: [id: string, label: string][]; keyUrl?: string; /** shown after the key link in options */ note?: string };
/** Display names, default (fast) models, the choices the model list offers (id, label), and where to get a key. */
export const PROVIDERS: Record<ProviderId, Info> = {
  chatgpt: { label: "ChatGPT (your plan)", model: "gpt-6-luna", models: [["gpt-6-luna", "GPT-6 Luna (default)"], ["gpt-6-luna-fast", "GPT-6 Luna Fast"], ["gpt-6.1-sol", "GPT-6.1 Sol"]] },
  // qwen3.7-plus is the only ClinePass model found that answers without hidden reasoning (0 reasoning tokens, first text 1.6-2.5 s on a
  // 7-bubble page). deepseek-v4.1-flash ignores every reasoning-off switch tried and thinks 7-25 s (up to 77 s) before its first text;
  // glm-5.3-flash and muse-spark refuse reasoning-off. DeepSeek stays selectable, and so does deepseek-v4-pro (reasoning-off honoured, ~1.3 s
  // first text when warm, but 5.8-10.9 s to the first byte in 2 of 2 tries after 17 s or more of idle).
  clinepass: { label: "ClinePass", model: "cline-pass/qwen3.7-plus", keyUrl: "https://cline.bot", models: [
    ["cline-pass/qwen3.7-plus", "Qwen 3.7 Plus (default, fast)"],
    ["cline-pass/deepseek-v4-pro", "DeepSeek V4 Pro (more accurate, slow to start after idle)"],
    ["cline-pass/deepseek-v4.1-flash", "DeepSeek V4.1 Flash (slow: hidden reasoning)"],
  ] },
  // Verified against the docs 2026-10-25 (no live request): Haiku 5.5 is `claude-haiku-5-5` at $0.10/$0.50 per MTok, Sonnet 5.5 `claude-sonnet-5-5` at $2/$10.
  // https://platform.claude.com/docs/en/models/overview. Max 5x/20x include $100/$200 of API credits a month, spent by any key of the linked Console organization.
  claude: { label: "Claude (API key; Max plans include monthly API credits)", model: "claude-haiku-5-5", keyUrl: "https://platform.claude.com/settings/keys",
    note: "A Max plan's monthly API credits are spent by keys from the Console organization linked to it (claude.ai, Settings, Billing); the plan login itself cannot be used here.", models: [
    ["claude-haiku-5-5", "Claude Haiku 5.5 (default, fast)"],
    ["claude-sonnet-5-5", "Claude Sonnet 5.5 (more accurate, slower, about 20x the price)"],
  ] },
  // 1017 with reasoning off: 0 reasoning tokens, first text 0.6-1.4 s, whole 7-bubble page 1.7-5.4 s at about $0.0002 on Sail fp4 (providers.ts sets the host preference).
  openrouter: { label: "OpenRouter", model: "deepseek/deepseek-v4.1-flash-1017", keyUrl: "https://openrouter.ai/keys",
    note: "Free uses $0 models: 20 requests a minute and 50 a day (1,000 a day once 10 credits were ever bought). Two of its three models are NVIDIA trial endpoints that may keep and train on the page text sent; if your OpenRouter privacy settings block that, they are skipped and only dots-3 (which does not train) answers.", models: [
    ["deepseek/deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash 1017 (default, fast, cheap)"],
    ["deepseek/deepseek-v4.1-flash", "DeepSeek V4.1 Flash (September snapshot)"],
    ["google/gemini-3.5-flash-lite", "Gemini 3.5 Flash Lite"],
    ["anthropic/claude-haiku-5.5", "Claude Haiku 5.5"],
    ["openai/gpt-6-luna", "GPT-6 Luna"],
    [OPENROUTER_FREE, "Free (rate-limited, may be slow)"],
  ] },
  runinfra: { label: "RunInfra", model: "deepseek-v4-1-flash-1017", keyUrl: "https://runinfra.ai", models: [
    ["deepseek-v4-1-flash-1017", "DeepSeek V4.1 Flash 1017 (default)"],
  ] },
};

const model = (id: ProviderId) => PROVIDERS[id].model;
export const DEFAULTS: Settings = {
  // a personal build with a baked ClinePass key keeps working out of the box
  provider: baked.clineKey ? "clinepass" : "chatgpt",
  fallback: baked.orKey !== "",
  font: wildWords ? "wildwords" : "scanlation",
  providers: {
    chatgpt: { key: "", model: model("chatgpt") },
    clinepass: { key: baked.clineKey, model: model("clinepass") },
    claude: { key: "", model: model("claude") },
    openrouter: { key: baked.orKey, model: model("openrouter") },
    runinfra: { key: "", model: model("runinfra") },
  },
  betterJapaneseOcr: false,
  bestJapaneseOcr: false,
  betterErase: false,
  ahead: 3,
  editGlossary: false,
  rev: REV,
};

/** Pages translated ahead of the reader (read by the content script, from its own storage key `ahead`): whole numbers 0..AHEAD_MAX, anything else is the default. */
export const AHEAD_MAX = 10;
export const aheadOf = (v: unknown): number => typeof v === "number" && !Number.isNaN(v) ? Math.min(AHEAD_MAX, Math.max(0, Math.round(v))) : DEFAULTS.ahead;
type Stored = Partial<{ [K in keyof Settings]: unknown }> & { caps?: unknown; orKey?: unknown; clineKey?: unknown; translator?: unknown };
const text = (v: unknown, fallback: string) => (typeof v === "string" && v.trim() ? v.trim() : fallback);

/**
 * Saved settings → a complete Settings: fills gaps with DEFAULTS and migrates the pre-providers shape
 * ({orKey, clineKey, translator}) — ClinePass stays the default, OpenRouter becomes the fallback if it had a key — and a replaced
 * default model (see REV) to the current one.
 */
export function normalize(saved: unknown): Settings {
  const s = (saved && typeof saved === "object" ? saved : {}) as Stored;
  if (!("providers" in s) && ("orKey" in s || "clineKey" in s || "translator" in s)) {
    return normalize({
      provider: "clinepass", fallback: text(s.orKey, "") !== "", caps: s.caps,
      providers: { clinepass: { key: s.clineKey }, openrouter: { key: s.orKey } },
    });
  }
  const given = (s.providers && typeof s.providers === "object" ? s.providers : {}) as Record<string, Partial<ProviderConfig> | undefined>;
  const providers = Object.fromEntries(PROVIDER_IDS.map((id) => {
    const chosen = text(given[id]?.model, model(id)), since = REPLACED[id]?.[chosen];
    return [id, {
      key: typeof given[id]?.key === "string" ? given[id]!.key!.trim() : DEFAULTS.providers[id].key,
      model: since !== undefined && !(Number(s.rev) >= since) ? model(id) : chosen,
    }];
  })) as Settings["providers"];
  return {
    provider: PROVIDER_IDS.find((id) => id === s.provider) ?? DEFAULTS.provider,
    fallback: typeof s.fallback === "boolean" ? s.fallback : DEFAULTS.fallback,
    // a saved font this build doesn't have (Wild Words in a public build) → the default. The old `caps` boolean: true was Wild Words
    // ALL CAPS (Official look without it); false was just the old default, so it takes the new one
    font: FONT_IDS.find((id) => id === s.font) ?? (s.caps === true ? (wildWords ? "wildwords" : "scanlation") : DEFAULTS.font),
    providers,
    betterJapaneseOcr: typeof s.betterJapaneseOcr === "boolean" ? s.betterJapaneseOcr : DEFAULTS.betterJapaneseOcr,
    bestJapaneseOcr: s.bestJapaneseOcr === true && s.betterJapaneseOcr === true,
    betterErase: typeof s.betterErase === "boolean" ? s.betterErase : DEFAULTS.betterErase,
    ahead: aheadOf(s.ahead),
    editGlossary: s.editGlossary === true,
    rev: REV,
  };
}

/** Cache identity includes every enabled fallback model, never credentials. The OpenRouter Free entry stands for its whole model list. */
const tagged = (id: ProviderId, s: Settings): string => (id === "openrouter" && s.providers[id].model === OPENROUTER_FREE ? FREE_MODELS.join("+") : s.providers[id].model);
export const modelTag = (s: Settings) => JSON.stringify([
  s.provider, tagged(s.provider, s), s.fallback,
  ...(s.fallback ? PROVIDER_IDS.filter((id) => id !== s.provider).map((id) => [id, tagged(id, s)]) : []),
  ...(s.betterJapaneseOcr ? [s.bestJapaneseOcr ? "manga-ocr-best" : "manga-ocr"] : []), // different source text → different translation; OFF keeps the tag (and every cached page) unchanged
]);

// Permission is per host, not per chapter URL. Treat www and the bare host as the same site.
export const siteKey = (url: string) => `site:${new URL(url).hostname.replace(/^www\./, '')}`;
