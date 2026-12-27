// Chrome only: the `browser` of ext.ts for every script of the Chrome build (build.ts puts this file in front of each and names it `sakuraBrowser`).
// Chrome has no persistent background page, so background.ts runs in an offscreen document, which may use only `runtime` messaging: its other calls are made by the
// service worker (chrome-worker.ts). Content scripts and the options page talk to the offscreen document directly, after the service worker has seen to it that it is there.
// Content scripts reach storage through the service worker too, which never hands them the settings (the provider keys).
// Chrome's messages are JSON of at most 64 MiB: the one binary field (`pixels.png`) goes ahead in base64 pieces, and every reply is wrapped, so that a failure or
// a missing listener reaches the sender.
import type { Pixels } from "./ext";

type Fn = (...args: any[]) => any;
declare const chrome: any;
export type Wrapped = { ok?: unknown } | { failed: string };
/** Messages of the Chrome build itself; everything else is a `Msg` for background.ts. `call`: from the offscreen document, `page`: from a content script. */
export type Relay = { relay: "wake" } | { relay: "call" | "page"; api: string; args: unknown[] } | { relay: "event"; name: "storage" | "tab"; args: unknown[] } | { relay: "piece"; id: string; data: string };

const reply = (work: Promise<unknown>, send: (r: Wrapped) => void) => { work.then((ok) => send({ ok }), (e) => send({ failed: String(e instanceof Error ? e.message : e) })); return true; };
const ask = async (msg: object) => {
  const r = await chrome.runtime.sendMessage(msg) as Wrapped | undefined;
  if (!r) throw new Error("the translator did not answer, try again"); // nobody listened: the offscreen document went after `wake`
  if ("failed" in r) throw new Error(r.failed);
  return r.ok;
};
const relay = (msg: Relay) => ask(msg);

/** Bytes per piece: base64 makes 32 MiB of them, half of what a message may hold. */
const PIECE = 24 << 20;
type Sent = { pixels: { pieces: string } };
const pack = async (m: { pixels?: Pixels }) => {
  if (!m.pixels) return m;
  const id = `${Date.now()}.${Math.random()}`, bytes = new Uint8Array(m.pixels.png);
  for (let at = 0; at < bytes.length; at += PIECE) await relay({ relay: "piece", id, data: (bytes.subarray(at, at + PIECE) as any).toBase64() });
  return { ...m, pixels: { pieces: id } } satisfies Sent;
};

const runtime = {
  getURL: (path: string) => chrome.runtime.getURL(path),
  getPlatformInfo: () => chrome.runtime.getPlatformInfo(),
  openOptionsPage: () => chrome.runtime.openOptionsPage(),
  sendMessage: async (msg: object) => { await relay({ relay: "wake" }); return ask(await pack(msg)); },
  onMessage: { addListener: (fn: Fn) => chrome.runtime.onMessage.addListener((msg: object, sender: unknown) => { if (!("relay" in msg)) void fn(msg, sender); }) },
};
const optionsPage = () => ({ storage: chrome.storage, tabs: chrome.tabs, runtime });

const events: Record<"storage" | "tab", Fn[]> = { storage: [], tab: [] };
const listen = () => chrome.runtime.onMessage.addListener((msg: Relay | object, sender: { tab?: unknown }, send: (r: Wrapped) => void) => {
  if ("relay" in msg && msg.relay === "event" && !sender.tab) { for (const fn of events[msg.name]) fn(...msg.args); send({}); }
});

const contentScript = () => {
  listen();
  const call = (api: string) => (...args: unknown[]) => relay({ relay: "page", api, args });
  return { runtime, storage: { local: { get: call("storage.get"), set: call("storage.set") }, onChanged: { addListener: (fn: Fn) => events.storage.push(fn) } } };
};

const offscreen = () => {
  listen();
  const call = (api: string) => (...args: unknown[]) => relay({ relay: "call", api, args });
  let registrations = 0;
  const pieces = new Map<string, Uint8Array<ArrayBuffer>[]>();
  const whole = async (m: { pixels?: { pieces: string } }) => {
    if (!m.pixels) return m;
    const got = pieces.get(m.pixels.pieces) ?? [];
    pieces.delete(m.pixels.pieces);
    return { ...m, pixels: { png: await new Blob(got).arrayBuffer() } satisfies Pixels };
  };
  chrome.runtime.onMessage.addListener((msg: Relay | object, _: unknown, send: (r: Wrapped) => void) => {
    if (!("relay" in msg) || msg.relay !== "piece") return;
    let list = pieces.get(msg.id);
    if (!list) { pieces.set(msg.id, list = []); setTimeout(() => pieces.delete(msg.id), 60_000); } // the page may be closed before it sends the rest
    list.push((Uint8Array as any).fromBase64(msg.data));
    send({});
  });
  return {
    runtime: {
      getURL: runtime.getURL,
      onMessage: { addListener: (fn: Fn) => chrome.runtime.onMessage.addListener((msg: { type: string; pixels?: { pieces: string } }, sender: { url?: string }, send: (r: Wrapped) => void) => {
        if ("relay" in msg) return;
        const ours = sender.url?.startsWith(chrome.runtime.getURL("")) || !/^(?:test|clear-pages|clear-glossaries)$/.test(msg.type); // the settings page's own messages: no web page's script may send them
        return reply(ours ? whole(msg).then((m) => fn(m, sender)) : Promise.reject(new Error("not allowed")), send);
      }) },
    },
    storage: { local: { get: call("storage.get"), set: call("storage.set"), remove: call("storage.remove"), getKeys: call("storage.getKeys") }, onChanged: { addListener: (fn: Fn) => events.storage.push(fn) } },
    tabs: { query: call("tabs.query"), sendMessage: call("tabs.sendMessage"), executeScript: call("tabs.executeScript"), onUpdated: { addListener: (fn: Fn) => events.tab.push(fn) } },
    // each registration has its own id: a site switched on, off and on again keeps the last one, in whatever order Chrome gets to them
    contentScripts: { register: async (script: object) => { const id = String(++registrations); await call("contentScripts.register")(id, script); return { unregister: () => call("contentScripts.unregister")(id) }; } },
  };
};
(globalThis as any).sakuraBrowser = location.protocol !== "chrome-extension:" ? contentScript() : location.pathname === "/offscreen.html" ? offscreen() : optionsPage();
