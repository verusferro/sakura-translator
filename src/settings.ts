import type { Settings } from "./pipeline";

// Build-time constant: your .env keys when built with BAKE_KEYS=1 (personal builds only), else empty strings.
declare const __BAKED_KEYS__: { orKey: string; clineKey: string };

export const DEFAULTS: Settings = {
  ...__BAKED_KEYS__,
  reader: "cline-pass/minimax-m3,inclusionai/ling-3.0-flash-vl:free,nex-agi/nex-n2.5-mini:free",
  translator: "cline-pass/deepseek-v4.1-flash",
};
