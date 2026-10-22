import type { Settings } from "./pipeline";

// Build-time constant: your .env keys when built with BAKE_KEYS=1 (personal builds only), else empty strings.
declare const __BAKED_KEYS__: { orKey: string; clineKey: string };

export const DEFAULTS: Settings = {
  ...(typeof __BAKED_KEYS__ === "undefined" ? { orKey: "", clineKey: "" } : __BAKED_KEYS__),
  translator: "cline-pass/deepseek-v4.1-flash",
};

// ClinePass model → [popup label, equivalent OpenRouter model for quota fallback].
// Bench (60 OCR lines + traps): the other ClinePass models were slower, pricier, or refused reasoning-off. DeepSeek stays.
export const TRANSLATORS = {
  "cline-pass/deepseek-v4.1-flash": ["DeepSeek V4.1 Flash", "deepseek/deepseek-v4.1-flash"],
} as const;

// Permission is per host, not per chapter URL. Treat www and the bare host as the same site.
export const siteKey = (url: string) => `site:${new URL(url).hostname.replace(/^www\./, '')}`;
