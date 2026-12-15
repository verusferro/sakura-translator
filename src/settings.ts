// Build-time constants: your .env keys when built with BAKE_KEYS=1 (personal builds only), else empty strings; and whether
// this build bundles Wild Words (PERSONAL_BUILD=1 with your own fonts/WildWords-Roman.ttf), decided in build.ts.
declare const __BAKED_KEYS__: { orKey: string; clineKey: string };
declare const __WILD_WORDS__: boolean;
declare const __ANIME_ACE__: boolean;
const baked = typeof __BAKED_KEYS__ === "undefined" ? { orKey: "", clineKey: "" } : __BAKED_KEYS__;
const wildWords = typeof __WILD_WORDS__ !== "undefined" && __WILD_WORDS__;
/** Whether this build bundles Anime Ace (PERSONAL_BUILD=1 with your own copy): the "Official look" font is Bubblegum Sans without it. */
export const ANIME_ACE = typeof __ANIME_ACE__ !== "undefined" && __ANIME_ACE__;

/** Listed in the options order, which is also the order `fallback` tries them: plan/free first, pay-per-token last. `claude` sits after clinepass and opencode:
 * a Max plan's monthly API credits are already paid for (spent by any key of the linked Console organization), so they are used before pay-per-token OpenRouter/RunInfra. */
export const PROVIDER_IDS = ["chatgpt", "clinepass", "opencode", "claude", "openrouter", "runinfra", "gemini"] as const;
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
 * The blank between two lines of lettering, in em, on top of the face's cap height. Not a cut-off: a style value set by the user's blind judging (2026-10-31, 24 pairs
 * each, Wild Words, ja-fix and held-out pages mixed): 0.37 (`lead20`, line height ×1.2) 17 preferred / 5 either / 2 old preferred; 0.27 (`lead10`) 12 / 9 / 3; a 4.25 px floor
 * for small lettering only (`leadfloor`) 6 / 15 / 1. The old 0.17 left small lettering tight (outline, halo and antialiasing do not shrink with the size). Cost: where the
 * lines fill the room the lettering is smaller (lead20 pairs: median -6%, worst -13%), which the verdicts accepted. Crops: fixtures/regress/rules/LINE_GAP/.
 */
const LINE_GAP = 0.37;
/**
 * Lettering fonts. `stack` is tried in order, so the personal-only faces fall back to a bundled one. `lh` is the line-height ratio
 * the layout breaks lines for. scanlation = the look of the official English release (Blambot Anime Ace, ALL CAPS); its fallback
 * is Bubblegum Sans, the closest free (OFL) face we tested. Wild Words' lowercase letters are alternate capital glyphs, so
 * `caps` is false for it: the translation is set as written, never forced to uppercase.
 * Leading: an all-caps face sets its lines its measured cap height (canvas `actualBoundingBoxAscent` of "H": Wild Words 0.82 em,
 * Boogaloo 0.73, Patrick Hand 0.66) plus `LINE_GAP` apart, so the visible lines fill the room the layout gives them; the CSS line box
 * does not matter for ink. Official look (Anime Ace, not bundled, so unmeasured) and Comic Neue (lowercase with descenders) keep
 * their looser leading, 0.08 and 0.13 em above the measured faces' (1.05 and 1.1 at a 0.17 em gap).
 */
export const FONTS = {
  scanlation: { label: "Official look", stack: "TLAA,TLBG,TLPH", caps: true, weight: 400, lh: 0.88 + LINE_GAP },
  boogaloo: { label: "Boogaloo, ALL CAPS", stack: "TLBO", caps: true, weight: 400, lh: 0.73 + LINE_GAP },
  patrick: { label: "Patrick Hand, ALL CAPS", stack: "TLPH", caps: true, weight: 400, lh: 0.66 + LINE_GAP },
  comic: { label: "Comic Neue Bold", stack: "TLCN", caps: false, weight: 700, lh: 0.93 + LINE_GAP },
  wildwords: { label: "Wild Words", stack: "TLWW", caps: false, weight: 400, lh: 0.82 + LINE_GAP },
} as const;
type BundledFont = keyof typeof FONTS;
/**
 * A font the user imported in the options page ("Import font"): its file is stored base64 under `userKey(id)`, the list of them under
 * `userFonts`. It is set as written (a comic font's lowercase letters are usually its capitals again, as in Wild Words) unless the ALL CAPS
 * switch is on. Its leading is measured at import the way the bundled faces' were: cap height (`cap`, "H") plus 0.17 em, plus the
 * descender of "gjpqy" (`drop`) when lowercase letters are set; in em.
 */
export type UserFont = { id: `user:${string}`; name: string; cap: number; drop: number };
export type FontId = BundledFont | UserFont["id"];
export const isUserFont = (v: unknown): v is UserFont["id"] => typeof v === "string" && /^user:[0-9a-f]{16}$/.test(v);
/** The CSS family and the storage key of an imported font. */
export const userFace = (id: UserFont["id"]) => `TLU${id.slice(5)}`;
export const userKey = (id: UserFont["id"]) => `userfont:${id.slice(5)}`;
/** The stored list of imported fonts, entries that don't parse dropped. */
export const userFontsOf = (v: unknown): UserFont[] =>
  Array.isArray(v) ? v.filter((f): f is UserFont => isUserFont(f?.id) && typeof f.name === "string" && f.cap > 0 && f.drop >= 0) : [];
/** The fonts this build offers: Wild Words only when it is bundled (its stack has no fallback, so it can never render as lowercase Bubblegum Sans). */
export const FONT_IDS = (Object.keys(FONTS) as BundledFont[]).filter((id) => id !== "wildwords" || wildWords);
/** How font `id` is set: a bundled one from FONTS, an imported one from its entry in `users` (one no longer imported: the default font);
 * `allCaps` (the options switch) sets every font in capitals. */
export function fontSpec(id: FontId, users: readonly UserFont[], allCaps: boolean): { label: string; stack: string; caps: boolean; weight: number; lh: number } {
  const u = isUserFont(id) ? users.find((f) => f.id === id) : undefined;
  if (!u) { const f = FONTS[isUserFont(id) ? DEFAULTS.font as BundledFont : id]; return { ...f, caps: f.caps || allCaps }; }
  // the leading stays in a sane range for an odd font's measurements
  return { label: u.name, stack: userFace(u.id), caps: allCaps, weight: 400, lh: Math.min(1.4, Math.max(0.8, u.cap + (allCaps ? 0 : u.drop) + LINE_GAP)) };
}

export type ProviderConfig = { key: string; model: string };
/**
 * Bumped whenever a provider's default model changes. REPLACED maps each retired default to the REV that replaced it: settings saved
 * under an older REV that still hold it move to the current default; a model chosen at or after that REV stays. Swapping a default: add
 * the old one with the new REV, bump REV, change `PROVIDERS[id].model`.
 */
const REV = 6;
const REPLACED: Partial<Record<ProviderId, Record<string, number>>> = { clinepass: { "cline-pass/deepseek-v4.1-flash": 2, "cline-pass/deepseek-v4-pro": 4 }, openrouter: { "deepseek/deepseek-v4.1-flash": 5, "google/gemini-3.5-flash-lite": 6 }, gemini: { "gemini-3.5-flash-lite": 6 } };
export type Settings = {
  /** the provider every translation starts with */
  provider: ProviderId;
  /** when the default fails (limit, quota, auth, network), try the other configured providers in `fallbackOrder`, minus `fallbackOff` */
  fallback: boolean;
  /** every provider but the default, in the order the fallback tries them (see `fallbackList()`, which makes it whole) */
  fallbackOrder: ProviderId[];
  /** providers the user switched off in the fallback list */
  fallbackOff: ProviderId[];
  /** lettering font (read by the content script) */
  font: FontId;
  /** pages pre-translated ahead of the one being read (0 = none), see `aheadOf` */
  ahead: number;
  /** shows the glossary button on pages (read by the content script from its own storage key `editGlossary`) */
  editGlossary: boolean;
  /** sets the lettering in capitals in every font (read by the content script from its own storage key `allCaps`), see `fontSpec` */
  allCaps: boolean;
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
  chatgpt: { label: "ChatGPT (Plus or higher)", model: "gpt-6-luna", models: [["gpt-6-luna", "GPT-6 Luna (default)"], ["gpt-6-luna-fast", "GPT-6 Luna Fast"], ["gpt-6.1-sol", "GPT-6.1 Sol"]] },
  // qwen3.7-plus is the only ClinePass model found that answers without hidden reasoning (0 reasoning tokens, first text 1.6-2.5 s on a
  // 7-bubble page). deepseek-v4.1-flash ignores every reasoning-off switch tried and thinks 7-25 s (up to 77 s) before its first text;
  // glm-5.3-flash and muse-spark refuse reasoning-off. DeepSeek stays selectable. deepseek-v4-pro was removed in REV 4 (V4.1 is better in
  // every way); a saved choice of it moves to the default.
  clinepass: { label: "ClinePass", model: "cline-pass/qwen3.7-plus", keyUrl: "https://cline.bot", models: [
    ["cline-pass/qwen3.7-plus", "Qwen 3.7 Plus (default, fast)"],
    ["cline-pass/deepseek-v4.1-flash", "DeepSeek V4.1 Flash (slow: hidden reasoning)"],
  ] },
  // OpenCode Go ($10/month plan) through its OpenAI chat-completions endpoint, which serves every Go text model (providers.ts). Live 2026-12-16 (tiny probes):
  // both DeepSeek ids accept reasoning_effort "none" (0 reasoning tokens); a short line took 1.2 s plain, 0.6 s Fast. Plain is the default: Go's monthly
  // allowance covers $100 of it against $20 of Fast (https://opencode.ai/inference/go/v1/models, `go.monthly_usage`).
  opencode: { label: "OpenCode Go", model: "deepseek-v4.1-flash", keyUrl: "https://opencode.ai/console",
    note: "Needs a Go subscription and a personal API key (oc_sk_…) from the OpenCode Console. OpenCode says Go is meant for coding agents and watches traffic for abuse, so heavy translation use may be flagged.", models: [
    ["deepseek-v4.1-flash", "DeepSeek V4.1 Flash (default)"],
    ["deepseek-v4.1-flash-fast", "DeepSeek V4.1 Flash Fast (about 2x faster, uses about 10x more of the Go allowance)"],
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
    ["google/gemini-3.1-flash-lite", "Gemini 3.1 Flash Lite (fixes some tricky lines, ~5x DeepSeek's cost)"],
    ["anthropic/claude-haiku-5.5", "Claude Haiku 5.5"],
    ["openai/gpt-6-luna", "GPT-6 Luna"],
    [OPENROUTER_FREE, "Free (rate-limited, may be slow)"],
  ] },
  runinfra: { label: "RunInfra", model: "deepseek-v4-1-flash-1017", keyUrl: "https://runinfra.ai", models: [
    ["deepseek-v4-1-flash-1017", "DeepSeek V4.1 Flash 1017 (default)"],
  ] },
  // Gemini API key through Google's OpenAI-compatible endpoint (providers.ts). 3.1 Flash-Lite was the best of the 2026-10-25 model sweep (PLAN.md §3.5).
  gemini: { label: "Google Gemini (API key)", model: "gemini-3.1-flash-lite", keyUrl: "https://aistudio.google.com/apikey",
    note: "A Google AI Pro/Ultra plan includes a monthly Google Cloud credit that pays for this key once its project has billing enabled (Google AI Studio, Billing). Without billing the key runs on the free tier: strict rate limits, and Google may use the text sent to improve its products.", models: [
    ["gemini-3.1-flash-lite", "Gemini 3.1 Flash-Lite (default, fast, about $0.001 a page)"],
  ] },
};

const model = (id: ProviderId) => PROVIDERS[id].model;
// a personal build with a baked ClinePass key keeps working out of the box
const defaultProvider: ProviderId = baked.clineKey ? "clinepass" : "chatgpt";
export const DEFAULTS: Settings = {
  provider: defaultProvider,
  fallback: baked.orKey !== "",
  fallbackOrder: PROVIDER_IDS.filter((id) => id !== defaultProvider),
  fallbackOff: [],
  font: wildWords ? "wildwords" : "scanlation",
  providers: {
    chatgpt: { key: "", model: model("chatgpt") },
    clinepass: { key: baked.clineKey, model: model("clinepass") },
    opencode: { key: "", model: model("opencode") },
    claude: { key: "", model: model("claude") },
    openrouter: { key: baked.orKey, model: model("openrouter") },
    runinfra: { key: "", model: model("runinfra") },
    gemini: { key: "", model: model("gemini") },
  },
  ahead: 3,
  editGlossary: false,
  allCaps: false,
  rev: REV,
};

/** Pages translated ahead of the reader (read by the content script, from its own storage key `ahead`): whole numbers 0..AHEAD_MAX, anything else is the default. */
export const AHEAD_MAX = 10;
export const aheadOf = (v: unknown): number => typeof v === "number" && !Number.isNaN(v) ? Math.min(AHEAD_MAX, Math.max(0, Math.round(v))) : DEFAULTS.ahead;
type Stored = Partial<{ [K in keyof Settings]: unknown }>;
const text = (v: unknown, fallback: string) => (typeof v === "string" && v.trim() ? v.trim() : fallback);

/**
 * Saved settings → a complete Settings: fills gaps with DEFAULTS and moves a replaced default model (see REV) to the current one.
 */
export function normalize(saved: unknown): Settings {
  const s = (saved && typeof saved === "object" ? saved : {}) as Stored;
  const given = (s.providers && typeof s.providers === "object" ? s.providers : {}) as Record<string, Partial<ProviderConfig> | undefined>;
  const providers = Object.fromEntries(PROVIDER_IDS.map((id) => {
    const chosen = text(given[id]?.model, model(id)), since = REPLACED[id]?.[chosen];
    return [id, {
      key: typeof given[id]?.key === "string" ? given[id]!.key!.trim() : DEFAULTS.providers[id].key,
      model: since !== undefined && !(Number(s.rev) >= since) ? model(id) : chosen,
    }];
  })) as Settings["providers"];
  const provider = PROVIDER_IDS.find((id) => id === s.provider) ?? DEFAULTS.provider;
  return {
    provider,
    fallback: typeof s.fallback === "boolean" ? s.fallback : DEFAULTS.fallback,
    fallbackOrder: wholeOrder(s.fallbackOrder, provider),
    fallbackOff: PROVIDER_IDS.filter((id) => Array.isArray(s.fallbackOff) && s.fallbackOff.includes(id)),
    // a saved font this build doesn't have (Wild Words in a public build) → the default; an imported one is checked against `userFonts` where it is set
    font: FONT_IDS.find((id) => id === s.font) ?? (isUserFont(s.font) ? s.font : DEFAULTS.font),
    providers,
    ahead: aheadOf(s.ahead),
    editGlossary: s.editGlossary === true,
    allCaps: s.allCaps === true,
    rev: REV,
  };
}

/** What the model menu calls the saved model (a custom id shows as typed); the menu's notes in parentheses are dropped. */
export function modelLabel(s: Settings, id: ProviderId): string {
  const m = s.providers[id].model;
  if (id === "openrouter" && m === OPENROUTER_FREE) return `Free (${FREE_MODELS.length} models)`;
  return PROVIDERS[id].models.find(([v]) => v === m)?.[1].replace(/ \(.*\)$/, "") ?? m;
}

/** A saved order made whole: known ids once each, the default left out, providers it lacks (new ones) last in PROVIDER_IDS order. */
const wholeOrder = (order: unknown, provider: ProviderId): ProviderId[] =>
  [...new Set([...(Array.isArray(order) ? order : []), ...PROVIDER_IDS])].filter((id): id is ProviderId => PROVIDER_IDS.includes(id) && id !== provider);
/** Every provider but the default, in the user's order (what the options list shows). */
export const fallbackList = (s: Settings): ProviderId[] => wholeOrder(s.fallbackOrder, s.provider);
/** The providers the fallback may try, in order: the list minus the ones switched off (not yet checked for being set up). */
export const fallbackEnabled = (s: Settings): ProviderId[] => fallbackList(s).filter((id) => !s.fallbackOff.includes(id));
/** Has a key, or for ChatGPT is signed in with plan usage (`planUsage`). */
export const isSetUp = (s: Settings, id: ProviderId, planUsage: boolean): boolean => (id === "chatgpt" ? planUsage : s.providers[id].key !== "");
/** The providers a translation tries, in order: the default, then with fallback on the enabled list, each only if set up. `usable()` and the options page both read this, so the page shows what runs. */
export const tryOrder = (s: Settings, planUsage: boolean): ProviderId[] => [s.provider, ...(s.fallback ? fallbackEnabled(s) : [])].filter((id) => isSetUp(s, id, planUsage));

/** Cache identity includes every enabled fallback model in order, never credentials. The OpenRouter Free entry stands for its whole model list. */
const tagged = (id: ProviderId, s: Settings): string => (id === "openrouter" && s.providers[id].model === OPENROUTER_FREE ? FREE_MODELS.join("+") : s.providers[id].model);
export const modelTag = (s: Settings) => JSON.stringify([
  s.provider, tagged(s.provider, s), s.fallback,
  ...(s.fallback ? fallbackEnabled(s).map((id) => [id, tagged(id, s)]) : []),
]);

// Permission is per host, not per chapter URL. Treat www and the bare host as the same site.
export const siteKey = (url: string) => `site:${new URL(url).hostname.replace(/^www\./, '')}`;
/** The site's reading direction: right to left or left to right, absent = inferred ("Auto"). Stored in `dirKey(url)`; the options page writes it, the background reads it for each translation. */
export type Dir = "rtl" | "ltr";
export const dirKey = (url: string) => `dir:${siteKey(url)}`;
export const dirOf = (stored: unknown): Dir | undefined => (stored === "rtl" || stored === "ltr" ? stored : undefined);
