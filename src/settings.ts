// Build-time constants: your .env keys when built with BAKE_KEYS=1 (personal builds only), else empty strings; decided in build.ts.
// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.
declare const __BAKED_KEYS__: { orKey: string; clineKey: string };
const baked = typeof __BAKED_KEYS__ === "undefined" ? { orKey: "", clineKey: "" } : __BAKED_KEYS__;

/** Listed in the options order, which is also the order `fallback` tries them: plan/free first, pay-per-token last. `claude` sits after clinepass and opencode:
 * a Max plan's monthly API credits are already paid for (spent by any key of the linked Console organization), so they are used before pay-per-token OpenRouter. */
export const PROVIDER_IDS = ["opencode", "clinepass", "claude", "openrouter", "gemini", "custom"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/** @font-face names → file under fonts/. Every bundled face is SIL OFL; any other font is imported by the user and kept in storage (see `UserFont`). */
// Bubblegum Sans draws "~" as a hyphen-like dash, so its range stops short of it and "~" comes from the next face in the stack.
export const FACES: Record<string, { file: string; weight: number; range?: string }> = {
  TLCN: { file: "ComicNeue-Bold.woff2", weight: 700 }, TLBG: { file: "BubblegumSans-Regular.woff2", weight: 400, range: "U+0-7D,U+7F-10FFFF" },
  TLBO: { file: "Boogaloo-Regular.woff2", weight: 400 }, TLPH: { file: "PatrickHand-Regular.woff2", weight: 400 },
  TLCNI: { file: "ComicNeue-BoldItalic-Latin.woff2", weight: 700 },
  TLGS: { file: "Grandstander-BoldItalic-Latin.woff2", weight: 700 },
  TLSH: { file: "ShantellSans-ExtraBold-Latin.woff2", weight: 800 }, TLAL: { file: "Almendra-Bold-Latin.woff2", weight: 700 },
  TLCP: { file: "CourierPrime-Bold-Latin.woff2", weight: 700 },
};
export const faceCss = (name: string, url: string) => `@font-face{font-family:${name};font-weight:${FACES[name]!.weight};src:url(${url});${FACES[name]!.range ? `unicode-range:${FACES[name]!.range}` : ""}}`;
/** The blank between two lines of lettering, in em, on top of the face's cap height. */
const LINE_GAP = 0.37;
/**
 * Lettering fonts. `stack` is tried in order. `lh` is the line-height ratio the layout breaks lines for. scanlation = the ALL CAPS look of
 * the official English releases, in Comic Neue Bold, the free (OFL) face closest to theirs across 24 series. It is stored for everyone who never
 * picked a font, so a new face for it reaches them too.
 * Leading: an all-caps face sets its lines its measured cap height (canvas `actualBoundingBoxAscent` of "H": Boogaloo 0.73 em, Comic Neue 0.68,
 * Patrick Hand 0.66, Shantell Sans ExtraBold 0.71, Almendra Bold 0.66) plus `LINE_GAP` apart, so the visible lines fill the room the layout gives them; the CSS line box
 * does not matter for ink. Bubblegum Sans keeps its looser leading. Courier Prime is set as written (not all caps), its leading its cap height (0.58) plus its
 * descender (0.20) plus `LINE_GAP`.
 */
export const FONTS = {
  scanlation: { label: "Comic Neue", stack: "TLCN,TLPH", caps: true, weight: 700, lh: 0.68 + LINE_GAP },
  bubblegum: { label: "Bubblegum Sans", stack: "TLBG,TLPH", caps: true, weight: 400, lh: 0.88 + LINE_GAP },
  boogaloo: { label: "Boogaloo", stack: "TLBO", caps: true, weight: 400, lh: 0.73 + LINE_GAP },
  patrick: { label: "Patrick Hand", stack: "TLPH", caps: true, weight: 400, lh: 0.66 + LINE_GAP },
  comicItalic: { label: "Comic Neue Italic", stack: "TLCNI,TLCN,TLPH", caps: true, weight: 700, lh: 0.68 + LINE_GAP },
  grandstander: { label: "Grandstander", stack: "TLGS,TLCN,TLPH", caps: true, weight: 700, lh: 0.65 + LINE_GAP },
  shantell: { label: "Shantell Sans", stack: "TLSH,TLCN,TLPH", caps: true, weight: 800, lh: 0.71 + LINE_GAP },
  almendra: { label: "Almendra", stack: "TLAL,TLCN,TLPH", caps: true, weight: 700, lh: 0.66 + LINE_GAP },
  courier: { label: "Courier Prime", stack: "TLCP,TLCN,TLPH", caps: false, weight: 700, lh: 0.58 + 0.20 + LINE_GAP },
} as const;
type BundledFont = keyof typeof FONTS;
/**
 * A font the user imported in the options page ("Import font"): its file is stored base64 under `userKey(id)`, the list of them under
 * `userFonts`. It is set as written (a comic font's lowercase letters are usually its capitals again, as in Wild Words).
 * Its leading is measured at import the way the bundled faces' were: cap height (`cap`, "H") plus 0.17 em, plus the
 * descender of "gjpqy" (`drop`); in em.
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
export const FONT_IDS = Object.keys(FONTS) as BundledFont[];
export type FontSpec = { label: string; stack: string; caps: boolean; weight: number; lh: number };
/** The leading of a font measured on the page or at import; it stays in a sane range for an odd font's measurements. */
const leading = (cap: number, drop: number) => Math.min(1.4, Math.max(0.8, cap + drop + LINE_GAP));
/** How font `id` is set: a bundled one from FONTS, an imported one from its entry in `users` (one no longer imported: the default font). */
export function fontSpec(id: FontId, users: readonly UserFont[]): FontSpec {
  const u = isUserFont(id) ? users.find((f) => f.id === id) : undefined;
  if (!u) return FONTS[isUserFont(id) ? DEFAULTS.font as BundledFont : id];
  return { label: u.name, stack: userFace(u.id), caps: false, weight: 400, lh: leading(u.cap, u.drop) };
}

/** The voices that can have a font of their own besides speech. */
export const VOICES = ["shout", "thought", "narration", "cry", "monster", "typed"] as const;
export type Voice = (typeof VOICES)[number];
/** Whose voice a unit is lettered in; undefined = speech. A quiet line is speech, however thick its pen. */
export const voiceOf = (u: { kind: string; emphasis?: true; voice?: "cry" | "monster" | "typed" }): Voice | undefined =>
  u.voice === "cry" || u.voice === "monster" || u.voice === "typed" ? u.voice : u.kind === "thought" || u.kind === "narration" ? u.kind : u.emphasis && /^(?:speech|shout)$/.test(u.kind) ? "shout" : undefined;
/** The font of each voice as stored. Settings from before the voices had fonts (`saved` absent) keep a font the user chose for every line. */
export const voicesOf = (saved: unknown, font: unknown): Record<Voice, FontId> => {
  const known = (f: unknown) => FONT_IDS.find((id) => id === f) ?? (isUserFont(f) ? f : undefined), chosen = known(font);
  return Object.fromEntries(VOICES.map((v) => [v, saved && typeof saved === "object" ? known((saved as Partial<Record<Voice, unknown>>)[v]) ?? DEFAULTS.voices[v] : chosen && chosen !== DEFAULTS.font ? chosen : DEFAULTS.voices[v]])) as Record<Voice, FontId>;
};
/** Which voice each freshly imported font is for, by the style in its name: a family imported whole fills them all. The first of a style wins. */
export function voicesFor(fonts: readonly { id: FontId; name: string }[]): Partial<Record<Voice | "speech", FontId>> {
  const italic = (n: string) => /italic|oblique/i.test(n), bold = (n: string) => /bold|heavy|black/i.test(n);
  const first = (want: (n: string) => boolean) => fonts.find((f) => want(f.name))?.id;
  const speech = first((n) => !italic(n) && !bold(n)), slanted = first((n) => italic(n) && !bold(n)), loud = first((n) => italic(n) && bold(n)) ?? first(bold);
  return speech || slanted ? { ...(speech && { speech }), ...(slanted && { thought: slanted, narration: slanted }), ...(loud && { shout: loud }) } : loud ? (fonts.length === 1 && !italic(fonts[0]!.name) ? { speech: loud } : { shout: loud }) : {};
}

/** `url`: only the custom provider's, its server address (see providers.ts `endpoint`). */
export type ProviderConfig = { key: string; model: string; url?: string };
/**
 * Bumped whenever a provider's default model changes. REPLACED maps each retired default to the REV that replaced it: settings saved
 * under an older REV that still hold it move to the current default; a model chosen at or after that REV stays. Swapping a default: add
 * the old one with the new REV, bump REV, change `PROVIDERS[id].model`.
 */
const REV = 7;
const REPLACED: Partial<Record<ProviderId, Record<string, number>>> = { clinepass: { "cline-pass/deepseek-v4.1-flash": 2, "cline-pass/deepseek-v4-pro": 4 }, openrouter: { "deepseek/deepseek-v4.1-flash": 5, "google/gemini-3.5-flash-lite": 6, "deepseek/deepseek-v4.1-flash-1017": 7 }, gemini: { "gemini-3.5-flash-lite": 6 } };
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
  /** Match emphasis, thoughts and narration in the default lettering preset. */
  /** the font of each voice besides speech (`font`) */
  voices: Record<Voice, FontId>;
  /** pages pre-translated ahead of the one being read (0 = none), see `aheadOf` */
  ahead: number;
  /** shows the glossary button on pages (read by the content script from its own storage key `editGlossary`) */
  editGlossary: boolean;
  stretch: boolean;
  /** sends one small picture of each panel to the provider to find crying, monster and typed voices */
  pictures: boolean;
  /** each provider's API key and chosen model */
  providers: Record<ProviderId, ProviderConfig>;
  /** the REV these settings were normalized under */
  rev: number;
};

/**
 * OpenRouter's "Free" menu entry: stored as this one model value and sent as FREE_ROUTER (providers.ts), OpenRouter's router that picks one
 * of the $0 models available at the time. A fixed list of free models broke as OpenRouter retired them (dots-3 was gone within 7 weeks).
 */
export const OPENROUTER_FREE = "free";
export const FREE_ROUTER = "openrouter/free";

type Info = { label: string; model: string; models: [id: string, label: string][]; keyUrl?: string; /** shown after the key link in options */ note?: string };
/** Display names, default (fast) models, the choices the model list offers (id, label), and where to get a key. */
export const PROVIDERS: Record<ProviderId, Info> = {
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
    note: "Use a personal key (oc_sk_…) with a Go subscription. Go is for coding agents, so heavy translation use may be flagged.", models: [
    ["deepseek-v4.1-flash", "DeepSeek V4.1 Flash (default)"],
    ["deepseek-v4.1-flash-fast", "DeepSeek V4.1 Flash Fast (about 2x faster, uses about 5x more of the Go allowance)"],
  ] },
  // Verified against the docs 2026-10-25 (no live request): Haiku 5.5 is `claude-haiku-5-5` at $0.10/$0.50 per MTok, Sonnet 5.5 `claude-sonnet-5-5` at $2/$10.
  // https://platform.claude.com/docs/en/models/overview. Max 5x/20x include $100/$200 of API credits a month, spent by any key of the linked Console organization.
  claude: { label: "Claude (API key; Max plans include monthly API credits)", model: "claude-haiku-5-5", keyUrl: "https://platform.claude.com/settings/keys",
    note: "To use Max credits, create a key in the Console organization linked under Claude Settings → Billing.", models: [
    ["claude-haiku-5-5", "Claude Haiku 5.5 (default, fast)"],
    ["claude-sonnet-5-5", "Claude Sonnet 5.5 (more accurate, slower, about 20x the price)"],
  ] },
  // OpenRouter's alias for DeepSeek's newest Flash (1214 on 2026-12-27: 7 lines in 0.8-1.3 s on OpenRouter's own routing, 0 reasoning tokens).
  openrouter: { label: "OpenRouter", model: "~deepseek/deepseek-flash-latest", keyUrl: "https://openrouter.ai/keys",
    note: "Free can switch models between pages. Limit: 20 requests per minute and 50 per day, or 1,000 per day after you buy $10 in credits.", models: [
    ["~deepseek/deepseek-flash-latest", "DeepSeek Flash, newest (default, fast, cheap)"],
    ["google/gemini-3.1-flash-lite", "Gemini 3.1 Flash Lite (fixes some tricky lines)"],
    ["anthropic/claude-haiku-5.5", "Claude Haiku 5.5"],
    ["openai/gpt-6-luna", "GPT-6 Luna"],
    [OPENROUTER_FREE, "Free (rate-limited, may be slow)"],
  ] },
  // Gemini API key through Google's OpenAI-compatible endpoint (providers.ts). 3.1 Flash-Lite was the best of the 2026-10-25 model sweep (PLAN.md §3.5).
  gemini: { label: "Google Gemini (API key)", model: "gemini-3.1-flash-lite", keyUrl: "https://aistudio.google.com/apikey",
    note: "Free keys have lower limits. To use Google AI Pro or Ultra credits, enable billing for the key’s project in AI Studio.", models: [
    ["gemini-3.1-flash-lite", "Gemini 3.1 Flash-Lite (default, fast, about $0.001 a page)"],
  ] },
  // Any OpenAI-compatible server: a hosted service not listed here, or a model served on this computer or network. No default model: the user names one.
  custom: { label: "Custom (OpenAI-compatible)", model: "", models: [],
    note: "For Ollama, set OLLAMA_ORIGINS=moz-extension://* before startup (chrome-extension://* in Chrome). For LM Studio, enable CORS. Chrome requires HTTPS for remote servers." },
};

const model = (id: ProviderId) => PROVIDERS[id].model;
// a personal build with a baked ClinePass key keeps working out of the box
const defaultProvider: ProviderId = baked.clineKey ? "clinepass" : "opencode";
export const DEFAULTS: Settings = {
  provider: defaultProvider,
  fallback: baked.orKey !== "",
  fallbackOrder: PROVIDER_IDS.filter((id) => id !== defaultProvider),
  fallbackOff: [],
  font: "scanlation",
  providers: {
    opencode: { key: "", model: model("opencode") },
    clinepass: { key: baked.clineKey, model: model("clinepass") },
    claude: { key: "", model: model("claude") },
    openrouter: { key: baked.orKey, model: model("openrouter") },
    gemini: { key: "", model: model("gemini") },
    custom: { key: "", model: "", url: "" },
  },
  ahead: 3,
  editGlossary: false,
  voices: { shout: "grandstander", thought: "comicItalic", narration: "comicItalic", cry: "shantell", monster: "almendra", typed: "courier" },
  stretch: false,
  pictures: false,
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
      ...(id === "custom" ? { url: text(given[id]?.url, "") } : {}),
    }];
  })) as Settings["providers"];
  const provider = PROVIDER_IDS.find((id) => id === s.provider) ?? DEFAULTS.provider;
  return {
    provider,
    fallback: typeof s.fallback === "boolean" ? s.fallback : DEFAULTS.fallback,
    fallbackOrder: wholeOrder(s.fallbackOrder, provider),
    fallbackOff: PROVIDER_IDS.filter((id) => Array.isArray(s.fallbackOff) && s.fallbackOff.includes(id)),
    // an unknown font → the default; an imported one is checked against `userFonts` where it is set
    font: FONT_IDS.find((id) => id === s.font) ?? (isUserFont(s.font) ? s.font : DEFAULTS.font),
    providers,
    ahead: aheadOf(s.ahead),
    editGlossary: s.editGlossary === true,
    voices: voicesOf(s.voices, s.font),
    stretch: s.stretch === true,
    pictures: s.pictures === true,
    rev: REV,
  };
}

/** What the model menu calls the saved model (a custom id shows as typed); the menu's notes in parentheses are dropped. */
export function modelLabel(s: Settings, id: ProviderId): string {
  const m = s.providers[id].model;
  if (id === "openrouter" && m === OPENROUTER_FREE) return "Free";
  return PROVIDERS[id].models.find(([v]) => v === m)?.[1].replace(/ \(.*\)$/, "") ?? m;
}

/** A saved order made whole: known ids once each, the default left out, providers it lacks (new ones) last in PROVIDER_IDS order. */
const wholeOrder = (order: unknown, provider: ProviderId): ProviderId[] =>
  [...new Set([...(Array.isArray(order) ? order : []), ...PROVIDER_IDS])].filter((id): id is ProviderId => PROVIDER_IDS.includes(id) && id !== provider);
/** Every provider but the default, in the user's order (what the options list shows). */
export const fallbackList = (s: Settings): ProviderId[] => wholeOrder(s.fallbackOrder, s.provider);
/** The providers the fallback may try, in order: the list minus the ones switched off (not yet checked for being set up). */
export const fallbackEnabled = (s: Settings): ProviderId[] => fallbackList(s).filter((id) => !s.fallbackOff.includes(id));
/** This is a page of the extension in Chrome (chrome.ts). */
export const inChrome = globalThis.location?.protocol === "chrome-extension:";
/**
 * The custom provider's chat-completions URL, or undefined when `url` is not an absolute http(s) address. A base URL (`http://localhost:11434/v1`)
 * gets `/chat/completions` added to its path, a full one is kept; a query (`?api-version=…`) stays as it is. In Chrome plain http is only for this
 * computer: its store wants page text and keys encrypted on the way.
 */
export function customEndpoint(url = ""): string | undefined {
  let u: URL;
  try { u = new URL(url.trim()); } catch { return undefined; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
  if (inChrome && u.protocol === "http:" && !/^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(u.hostname)) return undefined;
  const path = u.pathname.replace(/\/+$/, "");
  u.pathname = path.endsWith("/chat/completions") ? path : `${path}/chat/completions`;
  return u.href;
}
/** Whether provider `id` can be asked: a key, or for the custom provider a valid address and a model (a local server needs no key). */
export const isSetUp = (s: Settings, id: ProviderId): boolean => id === "custom" ? !!customEndpoint(s.providers.custom.url) && !!s.providers.custom.model : s.providers[id].key !== "";
/** The providers a translation tries, in order: the default, then with fallback on the enabled list, each only if set up. `complete()` and the options page both read this, so the page shows what runs. */
export const tryOrder = (s: Settings): ProviderId[] => [s.provider, ...(s.fallback ? fallbackEnabled(s) : [])].filter((id) => isSetUp(s, id));

// Permission is per host, not per chapter URL. Treat www and the bare host as the same site.
export const siteKey = (url: string) => `site:${new URL(url).hostname.replace(/^www\./, '')}`;
/** The site's reading direction: right to left or left to right, absent = inferred ("Auto"). Stored in `dirKey(url)`; the options page writes it, the background reads it for each translation. */
export type Dir = "rtl" | "ltr";
export const dirKey = (url: string) => `dir:${siteKey(url)}`;
export const dirOf = (stored: unknown): Dir | undefined => (stored === "rtl" || stored === "ltr" ? stored : undefined);
