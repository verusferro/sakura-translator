// Options page and (on Android) the browser-action popup. Every change saves itself; the background page owns
// ChatGPT sign-in and the Test call, so tokens never reach this page.
import "./ext";
import type { Msg, OptionsReply } from "./ext";
import { aheadOf, ANIME_ACE, DEFAULTS, dirKey, dirOf, FACES, faceCss, FONT_IDS, fontSpec, fallbackList, isSetUp, isUserFont, modelLabel, normalize, PROVIDER_IDS, PROVIDERS, siteKey, tryOrder, userFace, userFontsOf, userKey, type FontId, type ProviderId, type Settings, type UserFont } from "./settings";
import { fontsIn, fromBase64, toBase64 } from "./fontfile";
import { isGlossaryKey } from "./glossary";
import type { MangaStatus } from "./manga-ocr";
import type { EraseStatus } from "./erase-status";
import { storedModelBytes } from "./models";
import { estimatePageBytes } from "./pagecache";

const $ = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T;
const provider = $<HTMLSelectElement>("provider"), key = $("key"), model = $<HTMLSelectElement>("model"), custom = $("custom"), enabled = $("enabled");
const ask = (msg: Msg) => browser.runtime.sendMessage(msg) as Promise<OptionsReply>;
const failed = (e: unknown): OptionsReply => ({ error: String(e instanceof Error ? e.message : e) });

const name = (id: ProviderId) => PROVIDERS[id].label.replace(/ \(.*\)$/, ""); // the menu and headings say "Claude"; what a provider needs is under "About this provider"
for (const id of PROVIDER_IDS) provider.add(new Option(name(id), id));

let s: Settings = normalize(undefined), userFonts: UserFont[] = [];
let signedIn = false, planUsage = false, liveModels: string[] = [];
let enabledKey: string | undefined, errorKey: string | undefined, siteDirKey: string | undefined;

// --- saving: every edit persists immediately so closing the popup cannot drop a pending change
let shown = 0;
const written = new Set<string>(); // settings this page saved, as stored: their change events are not another page's
async function save() {
  written.add(JSON.stringify(s));
  await browser.storage.local.set({ settings: s, font: s.font, ahead: s.ahead, editGlossary: s.editGlossary, allCaps: s.allCaps }); // the content script reads only `font`, `userFonts`, `allCaps`, `ahead` and `editGlossary`, never the settings (provider keys)
  $("saved").classList.add("on");
  const mine = ++shown;
  setTimeout(() => { if (mine === shown) $("saved").classList.remove("on"); }, 1500);
}
const commit = () => { void save(); };

// --- translation card
/** Fills a model <select> and its custom-id box for provider `id`: the select lists the known models plus "" = a typed one; a saved id outside the list shows up pre-filled in the box. */
function fillModel(select: HTMLSelectElement, box: HTMLInputElement, id: ProviderId, list: [string, string][] = PROVIDERS[id].models) {
  select.replaceChildren(...[...list, ["", "Custom model id…"]].map(([v, l]) => new Option(l, v)));
  const saved = s.providers[id].model, known = list.some(([m]) => m === saved);
  select.value = known ? saved : "";
  box.hidden = known;
  box.value = known ? "" : saved;
  box.placeholder = PROVIDERS[id].model;
}
/** Saves model edits of the provider `id()` names (the main panel follows the default provider, the "other providers" rows are fixed). */
function wireModel(select: HTMLSelectElement, box: HTMLInputElement, id: () => ProviderId) {
  select.onchange = () => {
    box.hidden = select.value !== "";
    if (select.value) { s.providers[id()].model = select.value; hint(); commit(); } else box.focus();
  };
  box.oninput = () => { s.providers[id()].model = box.value.trim(); hint(); commit(); }; // empty → the default (see normalize)
}
function render() {
  const id = s.provider, info = PROVIDERS[id];
  provider.value = id;
  $("chatgpt").hidden = id !== "chatgpt";
  $("keyed").hidden = id === "chatgpt";
  key.value = s.providers[id].key;
  fillModel(model, custom, id, id === "chatgpt" && liveModels.length ? liveModels.map((m) => [m, m]) : info.models);
  $("key-label").textContent = `${name(id)} key`;
  const link = document.createElement("a");
  if (info.keyUrl) { link.href = info.keyUrl; link.target = "_blank"; link.rel = "noopener"; link.textContent = new URL(info.keyUrl).hostname; }
  $("key-hint").replaceChildren("Get a key at ", link, ".");
  $("key-hint").hidden = !info.keyUrl;
  $("key-note").textContent = info.note ?? "";
  $("key-note-box").hidden = !info.note;
  $("result").textContent = "";
  renderOthers();
  hint();
}
/** The other providers' keys and models, one block each; built when the section is opened (and rebuilt when the default provider changes). */
function renderOthers() {
  const box = $("others-list");
  if (!$<HTMLDetailsElement>("others").open) { box.replaceChildren(); return; }
  box.replaceChildren(...PROVIDER_IDS.filter((id) => id !== s.provider).map((id) => {
    const row = el("div", "", "other"), sel = el("select"), custom = el("input"), cfg = s.providers[id];
    row.append(el("h3", name(id)));
    if (id === "chatgpt") row.append(el("p", "Signs in under Provider: choose ChatGPT there.", "hint"));
    else {
      const k = el("input");
      Object.assign(k, { type: "password", value: cfg.key, placeholder: "API key", autocomplete: "off", spellcheck: false });
      k.autocapitalize = "off"; k.setAttribute("aria-label", `${name(id)} key`);
      k.oninput = () => { cfg.key = k.value.trim(); hint(); commit(); };
      row.append(k);
    }
    Object.assign(custom, { type: "text", autocomplete: "off", spellcheck: false });
    custom.autocapitalize = "off"; custom.setAttribute("aria-label", `${name(id)} custom model id`); sel.setAttribute("aria-label", `${name(id)} model`);
    fillModel(sel, custom, id); wireModel(sel, custom, () => id);
    row.append(sel, custom);
    return row;
  }));
}
const label = (id: ProviderId) => `${name(id)} · ${modelLabel(s, id)}`; // plain text: the model is picked in the provider menu above
const why = (id: ProviderId) => (id !== "chatgpt" ? "no key" : signedIn ? "plan usage is off" : "not signed in");
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "", cls = "") => Object.assign(document.createElement(tag), { textContent: text, className: cls });
/** The fallback list, as `usable()` will run it (both read `tryOrder()`); redrawn on every change of provider, model, key, sign-in or the switch. */
function hint() {
  const used = tryOrder(s, planUsage), out: HTMLElement[] = [];
  if (!used.includes(s.provider)) {
    out.push(el("p", `${name(s.provider)}: ${why(s.provider)}. ${s.fallback && used.length ? `${name(used[0]!)} is used instead.` : `Translations will fail until you ${s.provider === "chatgpt" ? "sign in" : "add a key"}.`}`, "bad"));
  } else if (!s.fallback) out.push(el("p", `Only ${label(s.provider)} is used.`));
  if (s.fallback) {
    const order = fallbackList(s), list = el("ol"), first = el("li");
    first.append(el("span", "1.", "num"), el("span", `${label(s.provider)} (default)`, "name"));
    list.append(first);
    for (const [i, id] of order.entries()) {
      const on = !s.fallbackOff.includes(id), ready = isSetUp(s, id, planUsage), name_ = el("span", label(id), "name");
      if (!ready) name_.append(el("small", `${why(id)}: skipped`));
      const sw = el("input");
      sw.type = "checkbox"; sw.checked = on; sw.setAttribute("role", "switch"); sw.setAttribute("aria-label", `Use ${name(id)} as a fallback`);
      sw.onchange = () => { s.fallbackOff = sw.checked ? s.fallbackOff.filter((x) => x !== id) : [...s.fallbackOff, id]; hint(); commit(); };
      const move = (to: number, text: string, dir: string) => {
        const b = el("button", text), aria = `Move ${name(id)} ${dir}`;
        b.type = "button"; b.setAttribute("aria-label", aria); b.disabled = to < 0 || to >= order.length;
        b.onclick = () => {
          const next = order.filter((x) => x !== id);
          next.splice(to, 0, id);
          s.fallbackOrder = next; hint(); commit();
          ($("path").querySelector<HTMLButtonElement>(`button[aria-label="${aria}"]:not(:disabled)`) ?? $("path").querySelector<HTMLButtonElement>("button:not(:disabled)"))?.focus();
        };
        return b;
      };
      const li = el("li", "", on && ready ? "" : "off");
      li.append(el("span", `${i + 2}.`, "num"), name_, sw, move(i - 1, "↑", "up"), move(i + 1, "↓", "down"));
      list.append(li);
    }
    out.push(list);
  }
  $("path").replaceChildren(...out);
}

async function refreshChatgpt(error?: string) {
  const r = await ask({ type: "chatgpt", op: "status" }).catch(failed);
  signedIn = r.signedIn === true;
  planUsage = r.planUsage === true;
  $("who").textContent = signedIn ? `Signed in${r.email ? ` as ${r.email}` : ""}` : "Not signed in";
  $("who").classList.toggle("in", signedIn);
  $("login").hidden = signedIn && planUsage && !r.reauthorize;
  $("login").textContent = r.reauthorize ? "Sign in again" : signedIn ? "Enable ChatGPT plan usage" : "Continue with ChatGPT";
  $("logout").hidden = !signedIn;
  const usageError = signedIn && !planUsage ? "Signed in, but ChatGPT plan usage isn't enabled for this app. Enable it above or choose another provider. Account or workspace eligibility may limit access." : "";
  const problem = r.error ?? error ?? usageError;
  message($("login-msg"), problem || (r.waiting ? "A sign-in is waiting in another tab. Finish it there, or tap the button again to start over." : ""), problem ? "bad" : undefined);
  $("login-trail").textContent = r.trail ? `Steps: ${r.trail}` : "";
  $("login-trail").hidden = !r.trail;
  hint();
  if (planUsage && !r.reauthorize && s.provider === "chatgpt") {
    const m = await ask({ type: "chatgpt", op: "models" }).catch(failed);
    if (m.models?.length) { liveModels = m.models; render(); }
    if (m.error) message($("login-msg"), `Couldn't load ChatGPT models: ${m.error}`, "bad");
  }
}
function message(el: HTMLElement, text: string, kind?: "ok" | "bad") {
  el.textContent = text;
  el.classList.toggle("ok", kind === "ok");
  el.classList.toggle("bad", kind === "bad");
}

// the new default leaves the list and the old default takes its place in it
provider.onchange = () => {
  const old = s.provider, next = provider.value as ProviderId, order = fallbackList(s);
  s.fallbackOrder = order.map((id) => (id === next ? old : id));
  s.fallbackOff = s.fallbackOff.filter((id) => id !== old && id !== next); // each is enabled when it next enters the list
  s.provider = next; render(); commit(); if (s.provider === "chatgpt") void refreshChatgpt();
};
key.oninput = () => { s.providers[s.provider].key = key.value.trim(); hint(); commit(); };
wireModel(model, custom, () => s.provider);
$<HTMLDetailsElement>("others").ontoggle = renderOthers;
$("show").onclick = () => { key.type = key.type === "password" ? "text" : "password"; $("show").textContent = key.type === "password" ? "Show" : "Hide"; };
$("fallback").onchange = () => { s.fallback = $("fallback").checked; hint(); commit(); };
$("fonts").onchange = (e) => { s.font = (e.target as HTMLInputElement).value as FontId; commit(); };
$("ahead").oninput = () => { s.ahead = aheadOf(Number($("ahead").value)); $("ahead-value").textContent = String(s.ahead); commit(); };
$("glossary-edit").onchange = () => { s.editGlossary = $("glossary-edit").checked; commit(); };
$("all-caps").onchange = () => { s.allCaps = $("all-caps").checked; renderFonts(); commit(); };

// --- quality: the background page downloads both models when it starts and one is not stored yet, and reports under the `jocr` / `erase` key
const mb = (n: number) => (n / 1e6).toFixed(0);
/** One status line per model: what the background reports (nothing yet: it is still checking the store). */
function showModel(id: string, name: string, status: MangaStatus | undefined, more = "") {
  const el = $(id);
  el.textContent = status?.state === "ready" ? `${name}: ready.${more}`
    : status?.state === "downloading" ? `${name}: downloading ${mb(status.done)} of ${mb(status.total)} MB…`
    : status?.state === "error" ? `${name}: download failed (${status.error}). It is tried again the next time the extension starts.`
    : `${name}: starting…`;
  el.classList.toggle("bad", status?.state === "error");
}
let jocr: MangaStatus | undefined;
const showJocr = () => showModel("jocr-status", "Japanese OCR model", jocr);
// the second erase model (text mask) downloads only when the first see-through caption needs it
let erase: EraseStatus | undefined;
const showErase = () => {
  const t = erase?.text;
  const more = t?.state === "downloading" ? ` Text mask: downloading ${mb(t.done)} of ${mb(t.total)} MB…`
    : t?.state === "ready" ? " Text mask: downloaded."
    : t?.state === "error" ? ` Text mask failed: ${t.error}.`
    : " Text mask: downloads when first needed.";
  showModel("erase-status", "Erase model", erase, more);
};

// --- reading: one radio card per font, each previewed in its own face (a <select> can't style its options on Android)
document.head.append(Object.assign(document.createElement("style"), {
  textContent: Object.keys(FACES).filter((name) => (name !== "TLAA" || ANIME_ACE) && (name !== "TLWW" || FONT_IDS.includes("wildwords"))).map((name) => faceCss(name, `fonts/${FACES[name]!.file}`)).join("\n"), // the personal faces are only declared when this build ships them: no failed font download
}));
function renderFonts() {
  // Anime Ace ships only in a personal build with your own copy; Wild Words is in FONT_IDS only when the build bundles it (see settings.ts)
  $("fonts").replaceChildren(...[...FONT_IDS, ...userFonts.map((f) => f.id)].map((id: FontId) => {
    const f = fontSpec(id, userFonts, s.allCaps);
    const label = document.createElement("label"), input = document.createElement("input"), text = document.createElement("span");
    const name = document.createElement("b"), sample = document.createElement("span");
    label.className = "font";
    Object.assign(input, { type: "radio", name: "font", value: id, checked: id === s.font });
    name.textContent = id === "scanlation" ? `Official look (${ANIME_ACE ? "Anime Ace" : "Bubblegum Sans"})` : f.label;
    sample.className = "sample";
    sample.textContent = "Wait a sec? A huge rock monster…";
    sample.style.cssText = `font-family:${f.stack},sans-serif;font-weight:${f.weight};${f.caps ? "text-transform:uppercase" : ""}`;
    text.append(name, sample);
    label.append(input, text);
    // a button inside a label does not select its radio
    if (isUserFont(id)) label.append(Object.assign(el("button", "✕", "remove"), { type: "button", title: `Remove ${f.label}`, ariaLabel: `Remove ${f.label}`, onclick: () => void removeFont(id) }));
    return label;
  }));
}
// Imported fonts are declared in this page from their stored bytes, so each one previews in its own face.
const declared = new Set<string>();
const declare = async (id: UserFont["id"], bytes: Uint8Array<ArrayBuffer>) => {
  if (declared.has(id)) return;
  document.fonts.add(await new FontFace(userFace(id), bytes).load()); // rejects what this browser can't read as a font
  declared.add(id);
};
/** Cap height and descender of an imported font, in em (settings.ts `UserFont`). */
function measured(id: UserFont["id"]) {
  const ctx = document.createElement("canvas").getContext("2d")!;
  ctx.font = `400 100px ${userFace(id)}`;
  return { cap: ctx.measureText("H").actualBoundingBoxAscent / 100, drop: Math.max(0, ctx.measureText("gjpqy").actualBoundingBoxDescent / 100) };
}
// The list of imported fonts is written only by an import or a removal, each from the stored list (another open options page may have
// changed it), and kept in step with every list another page writes (see the storage listener).
const storedFonts = async () => userFontsOf((await browser.storage.local.get("userFonts")).userFonts);
const preview = () => browser.storage.local.get(userFonts.map((f) => userKey(f.id))).then((stored) =>
  Promise.allSettled(userFonts.map((f) => typeof stored[userKey(f.id)] === "string" ? declare(f.id, fromBase64(stored[userKey(f.id)] as string)) : undefined)));
$("font-import").onclick = () => $("font-file").click();
$("font-file").onchange = async () => {
  const picked = [...($("font-file").files ?? [])], added: UserFont[] = [], problems: string[] = [];
  $("font-file").value = "";
  userFonts = await storedFonts();
  for (const file of picked) {
    try {
      const found = await fontsIn({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
      if (!found.length) throw new Error("no .ttf, .otf, .woff or .woff2 font in it");
      for (const f of found) {
        // the same file imported twice is one entry: the id is a hash of its bytes
        const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", f.bytes)).subarray(0, 8), id = `user:${[...hash].map((b) => b.toString(16).padStart(2, "0")).join("")}` as const;
        if (userFonts.some((u) => u.id === id)) continue;
        await declare(id, f.bytes).catch(() => { throw new Error(`${f.name} is not a font this browser can read`); });
        await browser.storage.local.set({ [userKey(id)]: toBase64(f.bytes) }); // the bytes before the list: a listed font is always stored
        const font = { id, name: f.name, ...measured(id) };
        userFonts.push(font); added.push(font);
      }
    } catch (e) { problems.push(`${file.name}: ${e instanceof Error ? e.message : e}`); }
  }
  if (added.length) {
    await browser.storage.local.set({ userFonts }); // listed before it is chosen
    s.font = added[0]!.id; // a font is imported to be used
    await save();
  }
  renderFonts();
  message($("font-msg"), [added.length ? `Imported ${added.map((f) => f.name).join(", ")}.` : "", ...problems].filter(Boolean).join(" ") || "Already imported.", problems.length ? "bad" : "ok");
};
async function removeFont(id: UserFont["id"]) {
  const gone = userFonts.find((f) => f.id === id);
  userFonts = (await storedFonts()).filter((f) => f.id !== id);
  await browser.storage.local.set({ userFonts }); // unlisted first: the content script never asks for a font that is not listed
  if (s.font === id) { s.font = DEFAULTS.font; await save(); }
  await browser.storage.local.remove(userKey(id));
  renderFonts();
  message($("font-msg"), `Removed ${gone?.name ?? "the font"}.`);
}

$("login").onclick = async () => {
  $("login").disabled = true;
  message($("login-msg"), "Finish signing in in the tab that just opened. This page updates when you're done.");
  const r = await ask({ type: "chatgpt", op: "login" }).catch(failed);
  $("login").disabled = false;
  await refreshChatgpt(r.error); // the refresh would otherwise replace this error with the stored one, or with nothing
};
$("logout").onclick = async () => {
  const r = await ask({ type: "chatgpt", op: "logout" }).catch(failed);
  await refreshChatgpt(r.error);
};
$("test").onclick = async () => {
  $("test").disabled = true;
  message($("result"), "Testing…");
  await save();
  const r = await ask({ type: "test", provider: s.provider }).catch(failed);
  message($("result"), r.error ?? `Works: ${((r.ms ?? 0) / 1000).toFixed(1)} s, "${r.text}"`, r.error ? "bad" : "ok");
  $("test").disabled = false;
};

// --- this site (the permission is per host; the last error is the one the content script stored for this page)
const error = $("error");
const showError = (text: string) => { error.textContent = text; error.hidden = !text; };

async function load() {
  // Android may not return a currentWindow. The tabs permission lets its popup read the active URL.
  const tabs = await browser.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0]?.url ? tabs[0] : (await browser.tabs.query({ active: true }))[0];
  if (tab?.url && /^https?:/.test(tab.url)) {
    enabledKey = siteKey(tab.url);
    errorKey = `error:${tab.url.split("#")[0]}`;
    $("site").textContent = `Translate ${new URL(tab.url).hostname}`;
    $("site-hint").textContent = "";
    enabled.disabled = false;
    siteDirKey = dirKey(tab.url);
    $<HTMLSelectElement>("dir").disabled = false;
  }
  const data = await browser.storage.local.get(["settings", "jocr", "erase", "userFonts", ...(enabledKey ? [enabledKey, errorKey!, siteDirKey!] : [])]);
  s = normalize(data.settings);
  userFonts = userFontsOf(data.userFonts);
  if (isUserFont(s.font) && !userFonts.some((f) => f.id === s.font)) s.font = DEFAULTS.font;
  showSettings();
  jocr = data.jocr as MangaStatus | undefined;
  showJocr();
  erase = data.erase as EraseStatus | undefined;
  showErase();
  void preview(); // each imported font previews in its own face once its bytes are read (the cards show the fallback until then)
  if (enabledKey) { enabled.checked = data[enabledKey] === true; $<HTMLSelectElement>("dir").value = dirOf(data[siteDirKey!]) ?? ""; showError(String(data[errorKey!] || "")); }
  void refreshStorage(); void refreshModels(); // after the first render: counting the stored rows must not delay it
  await refreshChatgpt();
}
/** The settings' controls, from `s`. */
function showSettings() {
  $("fallback").checked = s.fallback;
  $("ahead").value = String(s.ahead);
  $("ahead-value").textContent = String(s.ahead);
  $("glossary-edit").checked = s.editGlossary;
  $("all-caps").checked = s.allCaps;
  renderFonts();
  render();
}
void load().catch((e) => showError(String(e)));

// --- storage: the cached page translations (storage.local rows with their patches), the glossaries (`gloss:` rows) and the downloaded models (IndexedDB)
// A big reading history is hundreds of MB: `get(null)` or measuring every row would load it all into this page (and the shared extension process), so only the keys are listed and the pages' size is estimated from a sample.
const mb1 = (n: number) => `${(n / 1e6).toFixed(1)} MB`;
let sizing = false, sizeAgain = false;
async function refreshStorage() {
  if (sizing) { sizeAgain = true; return; }
  sizing = true;
  try {
    do {
      sizeAgain = false;
      const local = browser.storage.local;
      if (!local.getKeys) throw new Error("getKeys needs Firefox 143"); // older Firefox could only list keys by loading every row
      const all = await local.getKeys();
      // getBytesInUse is not on every Firefox: without it the size is the JSON length of the rows
      const usage = async (keys: string[]) => !keys.length ? 0 : local.getBytesInUse ? await local.getBytesInUse(keys) : JSON.stringify(await local.get(keys)).length;
      const glossaries = all.filter(isGlossaryKey), pages = all.filter((k) => /^tl\d*:/.test(k)).length, est = await estimatePageBytes(all, usage);
      $("pages-size").textContent = `Translated pages: ${pages.toLocaleString()}, ${est.exact ? "" : "about "}${mb1(est.bytes)}`;
      $("glossary-size").textContent = `Glossaries: ${glossaries.length} series, ${((await usage(glossaries)) / 1e3).toFixed(1)} KB`;
    } while (sizeAgain);
  } catch { $("pages-size").textContent = "Translated pages: size unavailable"; $("glossary-size").textContent = "Glossaries: size unavailable"; }
  finally { sizing = false; }
}
const refreshModels = () => storedModelBytes().then((n) => { $("models-size").textContent = `Downloaded models: ${mb1(n)}`; }, () => { $("models-size").textContent = "Downloaded models: size unavailable"; });
$("clear-pages").onclick = async () => {
  if (!confirm("Delete all saved page translations? Those pages are translated again when you open them. Your glossaries stay.")) return;
  const button = $("clear-pages");
  button.disabled = true;
  try { await ask({ type: "clear-pages" }); } catch (e) { showError(String(e)); }
  button.disabled = false;
  await refreshStorage();
};
$("clear-glossaries").onclick = async () => {
  if (!confirm("Delete the glossaries of all series, including the names you fixed? New pages start with an empty glossary.")) return;
  const button = $("clear-glossaries");
  button.disabled = true;
  try { await ask({ type: "clear-glossaries" }); } catch (e) { showError(String(e)); }
  button.disabled = false;
  await refreshStorage();
};

enabled.onchange = async () => {
  if (!enabledKey) return;
  await browser.storage.local.set({ [enabledKey]: enabled.checked, [errorKey!]: "" });
  showError("");
};
// Auto is the absent row: the background reads `dir:` for the page's site on every translation, so a change applies to the next page without a reload.
$<HTMLSelectElement>("dir").onchange = async (e) => {
  if (!siteDirKey) return;
  const dir = dirOf((e.target as HTMLSelectElement).value);
  await (dir ? browser.storage.local.set({ [siteDirKey]: dir }) : browser.storage.local.remove(siteDirKey));
};
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (enabledKey && changes[enabledKey]) enabled.checked = changes[enabledKey]?.newValue === true;
  if (siteDirKey && siteDirKey in changes) $<HTMLSelectElement>("dir").value = dirOf(changes[siteDirKey]?.newValue) ?? "";
  if (errorKey && changes[errorKey]) showError(String(changes[errorKey]?.newValue || ""));
  if (changes.chatgpt || changes.chatgptSignedIn || changes.chatgptLoginError) void refreshChatgpt();
  if (changes.erase) { erase = changes.erase.newValue as EraseStatus | undefined; showErase(); }
  if (changes.jocr) { jocr = changes.jocr.newValue as MangaStatus | undefined; showJocr(); }
  if (changes.erase || changes.jocr) void refreshModels(); // a model is downloading or finished
  if (changes.userFonts) { userFonts = userFontsOf(changes.userFonts.newValue); renderFonts(); void preview(); } // also an import or removal in another options page
  // another open options page saved: this one shows (and later saves) those settings, not its stale copy; this page's own saves, which can
  // arrive after a newer edit (typing a key), are not taken back
  if (changes.settings) { const json = JSON.stringify(changes.settings.newValue); if (!written.delete(json) && json !== JSON.stringify(s)) { s = normalize(changes.settings.newValue); showSettings(); } }
});
