// The Chrome build's service worker (see chrome.ts): keeps the offscreen document that runs background.ts, and makes the calls that document may not make itself.
import type { Relay, Wrapped } from "./chrome";

declare const chrome: any;
const PAGE = "offscreen.html", local = chrome.storage.local;
// content scripts run inside web pages: they get storage only through `pageCalls` below
void local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });

let opening: Promise<void> | undefined;
/** The offscreen document is there and listens (its script has run once `createDocument` resolves). */
const ensure = () => opening ??= (async () => {
  if ((await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] })).length) return;
  await chrome.scripting.unregisterContentScripts(); // a new background.ts registers the enabled sites itself and knows no older registration
  await chrome.offscreen.createDocument({ url: PAGE, reasons: ["WORKERS"], justification: "Runs the on-device text detection, OCR and image cleaning models in web workers." });
})().finally(() => { opening = undefined; });
const event = (name: "storage" | "tab", ...args: unknown[]) => { void ensure().then(() => chrome.runtime.sendMessage({ relay: "event", name, args } satisfies Relay)).catch((e: unknown) => console.warn("[translator] event lost:", e)); };

type Calls = Record<string, (...args: any[]) => Promise<unknown>>;
const calls: Calls = {
  "storage.get": (keys) => local.get(keys),
  "storage.set": (items) => local.set(items),
  "storage.remove": (keys) => local.remove(keys),
  "storage.getKeys": () => local.getKeys(),
  "tabs.query": (query) => chrome.tabs.query(query),
  "tabs.sendMessage": (tab, msg) => chrome.tabs.sendMessage(tab, msg),
  "tabs.executeScript": async (tab, { file }) => { await chrome.scripting.executeScript({ target: { tabId: tab }, files: [file] }); },
  "contentScripts.register": (id: string, s: { matches: string[]; js: { file: string }[]; runAt?: "document_start" | "document_end" | "document_idle"; world?: "MAIN" | "ISOLATED" }) => chrome.scripting.registerContentScripts([{ id, matches: s.matches, js: s.js.map((f) => f.file), runAt: s.runAt ?? "document_idle", ...(s.world && { world: s.world }), persistAcrossSessions: false }]),
  "contentScripts.unregister": (id: string) => chrome.scripting.unregisterContentScripts({ ids: [id] }),
};
// what content.ts reads and writes, never `settings`
const READS = /^(?:(?:site|bar|userfont):|(?:font|userFonts|allCaps|voices|stretch|ahead|editGlossary)$)/, WRITES = /^(?:bar|error):/;
const only = (keys: string[], allowed: RegExp) => { if (!keys.every((k) => allowed.test(k))) throw new Error("not allowed"); };
const pageCalls: Calls = {
  "storage.get": async (keys: string | string[]) => { only([keys].flat(), READS); return local.get(keys); },
  "storage.set": async (items: Record<string, unknown>) => { only(Object.keys(items), WRITES); await local.set(items); },
};

chrome.runtime.onMessage.addListener((msg: Relay | object, sender: { url?: string; tab?: unknown }, send: (r: Wrapped) => void) => {
  if (!("relay" in msg) || msg.relay === "event" || msg.relay === "piece") return;
  const open = msg.relay === "page" ? pageCalls : !sender.tab && sender.url === chrome.runtime.getURL(PAGE) ? calls : {};
  const work = msg.relay === "wake" ? ensure() : Object.hasOwn(open, msg.api) ? open[msg.api]!(...msg.args) : Promise.reject(new Error("not allowed"));
  work.then((ok) => send({ ok }), (e) => send({ failed: String(e instanceof Error ? e.message : e) }));
  return true;
});
chrome.storage.onChanged.addListener((changes: Record<string, { newValue?: unknown }>, area: string) => {
  if (area !== "local") return;
  const keys = Object.keys(changes);
  if (keys.some((k) => k.startsWith("site:") || k === "ahead")) event("storage", changes, area); // all that background.ts listens for
  // open pages: the values they may read, but not a font's bytes, and of the settings only the fact that they changed
  const told = Object.fromEntries(keys.filter((k) => k === "settings" || (READS.test(k) && !k.startsWith("userfont:"))).map((k) => [k, k === "settings" ? {} : changes[k]]));
  if (Object.keys(told).length) void chrome.tabs.query({ url: ["http://*/*", "https://*/*"] }).then((tabs: { id?: number }[]) => { for (const t of tabs) void chrome.tabs.sendMessage(t.id, { relay: "event", name: "storage", args: [told, area] } satisfies Relay).catch(() => undefined); }); // a tab without our script
});
chrome.tabs.onUpdated.addListener((id: number, info: { status?: string }, tab: { url?: string }) => { if (info.status && /^https?:/.test(tab.url ?? "")) event("tab", id, info, { url: tab.url }); });
chrome.runtime.onStartup.addListener(() => undefined); // starts this worker with the browser
void ensure();
