// The Chrome build's adapter (src/chrome.ts) and service worker (src/chrome-worker.ts), wired together over a stand-in for Chrome's messaging: JSON, 64 MiB at most.
import { beforeAll, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";

let adapter = "", worker = "";
beforeAll(async () => {
  const code = async (file: string) => { const b = await Bun.build({ entrypoints: [new URL(`../src/${file}`, import.meta.url).pathname], target: "browser", format: "iife" }); return b.outputs[0]!.text(); };
  adapter = await code("chrome.ts"); worker = await code("chrome-worker.ts");
});

type Listener = (msg: unknown, sender: object, send: (r: unknown) => void) => unknown;
type End = { listeners: Listener[]; sender: object };
const LIMIT = 64 << 20, SITE = "site:reader.test", ID = "*://reader.test/*";

/** `background`: what background.ts would do in each new offscreen document. */
function browserOf(background: (browser: any) => void, stored: Record<string, unknown> = {}) {
  const ends: Record<string, End | undefined> = {}, registered = new Map<string, object>(), changed: ((c: object, area: string) => void)[] = [];
  let held: Promise<void> | undefined; // an unregistration Chrome has not finished
  const deliver = (from: End, to: (End | undefined)[], msg: unknown) => {
    const json = JSON.stringify(msg);
    if (json.length > LIMIT) return Promise.reject(new Error("Message exceeded maximum allowed size of 64MiB."));
    return new Promise<unknown>((resolve) => {
      let waits = false;
      for (const end of to) if (end && end !== from) for (const l of [...end.listeners]) if (l(JSON.parse(json), from.sender, (r) => resolve(r === undefined ? undefined : JSON.parse(JSON.stringify(r)))) === true) waits = true;
      if (!waits) queueMicrotask(() => resolve(undefined));
    });
  };
  const area = {
    setAccessLevel: async () => {}, getKeys: async () => Object.keys(stored),
    get: async (keys: string | string[] | null) => Object.fromEntries((keys === null ? Object.keys(stored) : [keys].flat()).filter((k) => k in stored).map((k) => [k, stored[k]])),
    set: async (items: Record<string, unknown>) => { Object.assign(stored, items); const c = Object.fromEntries(Object.entries(items).map(([k, newValue]) => [k, { newValue }])); for (const fn of changed) fn(c, "local"); },
  };
  const event = { addListener: () => {} };
  const run = (name: string, code: string, sender: object, location: object, more: object = {}) => {
    const end: End = ends[name] = { listeners: [], sender };
    const others = () => (name === "page" ? ["worker", "offscreen"] : ["worker", "offscreen", "options"]).map((n) => ends[n]);
    const chrome = { runtime: { getURL: (p: string) => `chrome-extension://id/${p}`, sendMessage: (m: unknown) => deliver(end, others(), m), onMessage: { addListener: (l: Listener) => { end.listeners.push(l); } }, onStartup: event, getContexts: async () => (ends.offscreen ? [1] : []) }, ...more };
    const box: any = { chrome, location, console, Promise, URL, Blob, Uint8Array, Error, setTimeout: () => 0, queueMicrotask };
    box.globalThis = box;
    runInNewContext(code, box);
    return box.sakuraBrowser;
  };
  run("worker", worker, {}, {}, {
    storage: { local: area, onChanged: { addListener: (fn: never) => changed.push(fn) } },
    tabs: { onUpdated: event, query: async () => [{ id: 1 }], sendMessage: async (_: number, m: unknown) => deliver(ends.worker!, [ends.page], m) },
    scripting: {
      registerContentScripts: async ([s]: { id: string }[]) => { if (registered.has(s!.id)) throw new Error("Duplicate script ID"); registered.set(s!.id, s!); },
      unregisterContentScripts: async (o?: { ids: string[] }) => { await held; for (const id of o?.ids ?? [...registered.keys()]) registered.delete(id); },
    },
    offscreen: { createDocument: async () => { background(run("offscreen", adapter, { url: "chrome-extension://id/offscreen.html" }, { protocol: "chrome-extension:", pathname: "/offscreen.html" })); } },
  });
  return { page: run("page", adapter, { tab: { id: 1 }, url: "https://reader.test/1" }, { protocol: "https:", pathname: "/1" }), raw: (m: unknown) => deliver(ends.page!, [ends.worker, ends.offscreen], m), area, stored, registered, lose: () => { ends.offscreen = undefined; }, hold: (until: Promise<void>) => { held = until; } };
}
const answers = (fn: (msg: any, sender: any) => unknown) => (b: any) => b.runtime.onMessage.addListener(fn);

test("a page script gets no provider key: not by asking, not by posing as the background page, not from a change", async () => {
  const b = browserOf(answers(() => undefined), { settings: { key: "SECRET" }, font: "f" }), told = Promise.withResolvers<unknown>();
  b.page.storage.onChanged.addListener(told.resolve);
  expect(await b.page.storage.local.get(["font"])).toEqual({ font: "f" });
  for (const keys of ["settings", ["font", "settings"], null]) expect(b.page.storage.local.get(keys)).rejects.toThrow();
  expect(b.page.storage.local.set({ settings: {} })).rejects.toThrow("not allowed");
  expect(await b.raw({ relay: "call", api: "storage.get", args: [null] })).toEqual({ failed: "not allowed" });
  await b.area.set({ settings: { key: "SECRET2" } });
  expect(await told.promise).toEqual({ settings: {} }); // that they changed, not what they are
  for (const type of ["test", "clear-pages", "clear-glossaries"]) expect(b.page.runtime.sendMessage({ type })).rejects.toThrow("not allowed"); // the settings page's own
});

test("a page's pixels arrive whole when they are too big for one message", async () => {
  const png = new Uint8Array(70 << 20).map((_, i) => i * 7).buffer;
  const b = browserOf(answers(async (m) => ({ same: Buffer.from(m.pixels.png).equals(Buffer.from(png)), src: m.src })));
  expect(await b.page.runtime.sendMessage({ type: "translate", src: "px:1", pixels: { png } })).toEqual({ same: true, src: "px:1" });
}, 30_000);

test("failures and a missing background page reach the sender; a message without a reply does not fail", async () => {
  const b = browserOf(answers((m) => (m.type === "bad" ? Promise.reject(new Error("no such page")) : undefined)));
  expect(b.page.runtime.sendMessage({ type: "bad" })).rejects.toThrow("no such page");
  expect(await b.page.runtime.sendMessage({ type: "cancel" })).toBeUndefined();
  b.lose();
  expect(await b.page.runtime.sendMessage({ type: "cancel" })).toBeUndefined(); // it is opened again
});

test("Chrome keeps runAt and world for a page-world registration and forwards an ahead setting change", async () => {
  const registered = Promise.withResolvers<void>(), changed = Promise.withResolvers<Record<string, unknown>>();
  const b = browserOf((browser) => {
    browser.storage.onChanged.addListener((c: Record<string, unknown>) => { if ("ahead" in c) changed.resolve(c); });
    void browser.contentScripts.register({ matches: [ID], js: [{ file: "/ahead.js" }], runAt: "document_start", world: "MAIN" }).then(() => registered.resolve());
  });
  await registered.promise;
  expect([...b.registered.values()]).toContainEqual({ id: expect.any(String), matches: [ID], js: ["/ahead.js"], runAt: "document_start", world: "MAIN", persistAcrossSessions: false });
  await b.area.set({ ahead: 0 });
  expect(await changed.promise).toEqual({ ahead: { newValue: 0 } });
});

test("a site switched off and on at once stays registered; one switched off while the background page was gone does not", async () => {
  let on: any;
  const reopened = Promise.withResolvers<void>();
  const b = browserOf((browser) => {
    if (on) reopened.resolve(); // the second background page
    on = () => browser.contentScripts.register({ matches: [ID], js: [{ file: "/content.js" }] });
    answers(() => undefined)(browser);
  });
  await b.page.runtime.sendMessage({ type: "x" });
  // on, off, on: Chrome gets to the second registration before the first one's end
  const first = on(), chrome = Promise.withResolvers<void>();
  b.hold(chrome.promise);
  const going = first.then((r: { unregister(): Promise<void> }) => r.unregister()), again = on();
  await again;
  chrome.resolve();
  await going;
  expect(b.registered.size).toBe(1);
  b.lose();
  await b.area.set({ [SITE]: false });
  await reopened.promise;
  expect(b.registered.size).toBe(0);
});
