// The slice of the WebExtension API this extension uses (Firefox `browser.*`, promise-based).
import type { Unit } from "./pipeline";

export type Msg =
  | { type: "translate"; src: string; page: string }
  | { type: "status" };
export type TranslateReply = { units: Unit[] } | { error: string };

type Listener = (msg: Msg, sender: unknown) => Promise<unknown> | undefined;
declare global {
  const browser: {
    runtime: {
      getURL(path: string): string;
      sendMessage(msg: Msg): Promise<unknown>;
      onMessage: { addListener(fn: Listener): void };
      openOptionsPage(): Promise<void>;
    };
    storage: {
      local: {
        get(keys: string | string[] | null): Promise<Record<string, unknown>>;
        set(items: Record<string, unknown>): Promise<void>;
      };
      onChanged: { addListener(fn: (changes: Record<string, { newValue?: unknown }>, area: string) => void): void };
    };
    tabs: { query(query: { active: boolean; currentWindow?: boolean }): Promise<{ url?: string }[]> };
  };
}
