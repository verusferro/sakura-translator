// The slice of the WebExtension API this extension uses (Firefox `browser.*`, promise-based).
import type { Unit } from "./pipeline";
import type { ProviderId } from "./settings";

/** A page the background cannot fetch (a canvas, a blob: image): its PNG bytes, made by the content script; `src` is then `px:` + size and hash of them. */
export type Pixels = { png: ArrayBuffer };
export type Msg =
  | { type: "translate"; src: string; page: string; pixels?: Pixels; /** the user asked for this page again: not from the cache, another wording */ again?: true }
  | { type: "prefetch"; src: string; page: string; owner: string; pixels?: Pixels }
  | { type: "cancel-prefetch"; owner: string }
  | { type: "abandon"; src: string }
  | { type: "ready"; srcs: string[] }
  | { type: "units"; key: string; /** the strip's job, from the `translate` reply */ job: number; part: number; from: number; page: string }
  | { type: "patches"; key: string; part?: number; job?: number }
  | { type: "clear-pages" }
  | { type: "glossary-get" }
  | { type: "glossary-save"; entries: { src: string; en: string }[]; /** the `series` the `glossary-get` reply named: the background refuses the save when the tab's page is in another series now */ series: string }
  | { type: "clear-glossaries" }
  | { type: "status" }
  | { type: "chatgpt"; op: "status" | "login" | "logout" | "models" }
  | { type: "test"; provider: ProviderId };
/** The units of a translated image in page order (those still `pending` get their patches from a `patches` message), or why it failed.
 * `more`: a tall image is translated top first and these are only its first part: the next ones come one at a time from `units` messages (`MoreReply`), their units follow these in the page's unit order.
 * `image`: only this image could not be fetched or decoded (a logo, spinner or ad); other images on the page still translate. */
export type TranslateReply = { units: Unit[]; key: string; more?: true; /** with `more`: this translation of the page (another one of the same page, "translate again", has other units) */ job?: number } | { error: string; image?: true };
/** Reply to a `units` message: part `part` of a page (`from`: how many units the asker already holds, for the case the running job is gone and the page is read from the cache whole); `more` while another part follows; or why the page failed after its first part. */
export type MoreReply = { units: Unit[]; more?: true } | { error: string };
/** Inpainted patches (data URLs) of the `pending` units of a translated image, by unit index; null where inpainting failed. A `patches` message with `part` asks for that part's units only (indexes stay those of the whole page). */
export type PatchReply = { patches: Record<number, string | null> };
/** Replies of the options-page messages: `error` is text for the UI, the other fields depend on the request. */
export type OptionsReply = { error?: string; signedIn?: boolean; planUsage?: boolean; reauthorize?: boolean; waiting?: boolean; trail?: string; email?: string; models?: string[]; ms?: number; text?: string };

type Listener = (msg: Msg, sender: { tab?: { url?: string } }) => Promise<unknown> | undefined;
type Event<F> = { addListener(fn: F): void; removeListener(fn: F): void };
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
        getKeys?(): Promise<string[]>; // Firefox 143+
        getBytesInUse?(keys: string | string[] | null): Promise<number>;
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
      onUpdated: Event<(id: number, info: { status?: string; url?: string; title?: string }, tab: { url?: string }) => void>;
    };
    webRequest: {
      onBeforeRequest: {
        addListener(fn: (d: { url: string; tabId: number }) => { cancel?: boolean }, filter: { urls: string[]; types: string[] }, extra: string[]): void;
      };
    };
  };
}
