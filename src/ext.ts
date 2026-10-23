// The slice of the WebExtension API this extension uses (Firefox `browser.*`, promise-based).
import type { Unit } from "./pipeline";
import type { ProviderId } from "./settings";

export type Msg =
  | { type: "patches"; src: string; page: string }
  | { type: "status" }
  | { type: "chatgpt"; op: "status" | "login" | "logout" | "models" }
  | { type: "test"; provider: ProviderId };
/** The content script opens a "translate" port, sends `TranslateRequest` once, and gets `TranslateMsg`s until `done` or `error`. */
export type TranslateRequest = { src: string; page: string };
export type TranslateMsg =
  /** every unit the image may get, with no English yet: the page's sizing is chosen from them before the first bubble */
  | { type: "plan"; units: Unit[] }
  /** units whose English is ready (more follow) */
  | { type: "units"; units: Unit[] }
  /** the final units of the image, page order (a cached image sends only this); units still `pending` get their patches from a `patches` message */
  | { type: "done"; units: Unit[] }
  | { type: "error"; error: string };
export type Port = {
  name: string;
  postMessage(msg: unknown): void;
  disconnect(): void;
  onMessage: { addListener(fn: (msg: unknown) => void): void };
  onDisconnect: { addListener(fn: () => void): void };
};
/** Inpainted patches (data URLs) of the `pending` units of a translated image, by unit `id` (index for old cached units); null where inpainting failed. */
export type PatchReply = { patches: Record<number, string | null> };
/** Replies of the options-page messages: `error` is text for the UI, the other fields depend on the request. */
export type OptionsReply = { error?: string; signedIn?: boolean; email?: string; models?: string[]; ms?: number; text?: string };

type Listener = (msg: Msg, sender: unknown) => Promise<unknown> | undefined;
type Event<F> = { addListener(fn: F): void; removeListener(fn: F): void };
declare global {
  const browser: {
    runtime: {
      getURL(path: string): string;
      sendMessage(msg: Msg): Promise<unknown>;
      connect(info: { name: string }): Port;
      onConnect: { addListener(fn: (port: Port) => void): void };
      onMessage: { addListener(fn: Listener): void };
      openOptionsPage(): Promise<void>;
    };
    storage: {
      local: {
        get(keys: string | string[] | null): Promise<Record<string, unknown>>;
        set(items: Record<string, unknown>): Promise<void>;
        remove(keys: string | string[]): Promise<void>;
      };
      onChanged: { addListener(fn: (changes: Record<string, { newValue?: unknown }>, area: string) => void): void };
    };
    tabs: {
      query(query: { active: boolean; currentWindow?: boolean }): Promise<{ url?: string }[]>;
      create(props: { url: string }): Promise<{ id: number }>;
      remove(id: number): Promise<void>;
      onRemoved: Event<(id: number) => void>;
      onUpdated: Event<(id: number, info: { status?: string; url?: string }, tab: { url?: string }) => void>;
    };
    webRequest: {
      onBeforeRequest: {
        addListener(fn: (d: { url: string; tabId: number }) => { cancel?: boolean }, filter: { urls: string[]; types: string[] }, extra: string[]): void;
      };
    };
  };
}
