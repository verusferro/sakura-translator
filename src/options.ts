// Options page and (on Android) the browser-action popup. Every change saves itself; the background page owns
// ChatGPT sign-in and the Test call, so tokens never reach this page.
import "./ext";
import type { Msg, OptionsReply } from "./ext";
import { aheadOf, FACES, faceCss, FONT_IDS, FONTS, normalize, PROVIDER_IDS, PROVIDERS, siteKey, type FontId, type ProviderId, type Settings } from "./settings";
import { isGlossaryKey } from "./glossary";
import type { MangaStatus } from "./manga-ocr";
import type { EraseStatus } from "./erase-status";
import { storedModelBytes } from "./models";
import { pageKeys } from "./pagecache";

const $ = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T;
const provider = $<HTMLSelectElement>("provider"), key = $("key"), model = $<HTMLSelectElement>("model"), custom = $("custom"), enabled = $("enabled");
const ask = (msg: Msg) => browser.runtime.sendMessage(msg) as Promise<OptionsReply>;
const failed = (e: unknown): OptionsReply => ({ error: String(e instanceof Error ? e.message : e) });

for (const id of PROVIDER_IDS) provider.add(new Option(PROVIDERS[id].label, id));

let s: Settings = normalize(undefined);
let signedIn = false, planUsage = false, liveModels: string[] = [];
let enabledKey: string | undefined, errorKey: string | undefined;

// --- saving: every edit persists immediately so closing the popup cannot drop a pending change
let shown = 0;
async function save() {
  await browser.storage.local.set({ settings: s, font: s.font, ahead: s.ahead, editGlossary: s.editGlossary }); // the content script reads only `font`, `ahead` and `editGlossary`, never the settings (provider keys)
  $("saved").classList.add("on");
  const mine = ++shown;
  setTimeout(() => { if (mine === shown) $("saved").classList.remove("on"); }, 1500);
}
const commit = () => { void save(); };

// --- translator card
function render() {
  const id = s.provider, info = PROVIDERS[id];
  provider.value = id;
  $("chatgpt").hidden = id !== "chatgpt";
  $("keyed").hidden = id === "chatgpt";
  key.value = s.providers[id].key;
  // the select lists the known ids plus "" = a typed one; a saved id outside the list shows up pre-filled in the text box
  const list: [string, string][] = id === "chatgpt" && liveModels.length ? liveModels.map((m) => [m, m]) : info.models;
  model.replaceChildren(...[...list, ["", "Custom model id…"]].map(([v, l]) => new Option(l, v)));
  const saved = s.providers[id].model, known = list.some(([m]) => m === saved);
  model.value = known ? saved : "";
  custom.hidden = known;
  custom.value = known ? "" : saved;
  custom.placeholder = info.model;
  $("key-label").textContent = `${info.label} key`;
  const link = document.createElement("a");
  if (info.keyUrl) { link.href = info.keyUrl; link.target = "_blank"; link.rel = "noopener"; link.textContent = new URL(info.keyUrl).hostname; }
  $("key-hint").replaceChildren("Get a key at ", link, info.note ? `. ${info.note}` : "");
  $("key-hint").hidden = !info.keyUrl;
  $("result").textContent = "";
  hint();
}
function hint() {
  const others = PROVIDER_IDS.filter((id) => id !== s.provider && (id === "chatgpt" ? planUsage : s.providers[id].key !== ""));
  const label = PROVIDERS[s.provider].label;
  $("fallback-hint").textContent = others.length
    ? `If ${label} hits a limit or fails, it tries ${others.map((id) => PROVIDERS[id].label).join(", then ")}.`
    : `If ${label} hits a limit or fails, it tries your other providers. None is set up yet: pick one above and add its key.`;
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

provider.onchange = () => { s.provider = provider.value as ProviderId; render(); commit(); if (s.provider === "chatgpt") void refreshChatgpt(); };
key.oninput = () => { s.providers[s.provider].key = key.value.trim(); hint(); commit(); };
model.onchange = () => {
  custom.hidden = model.value !== "";
  if (model.value) { s.providers[s.provider].model = model.value; commit(); } else custom.focus();
};
custom.oninput = () => { s.providers[s.provider].model = custom.value.trim(); commit(); }; // empty → the default (see normalize)
$("show").onclick = () => { key.type = key.type === "password" ? "text" : "password"; $("show").textContent = key.type === "password" ? "Show" : "Hide"; };
$("fallback").onchange = () => { s.fallback = $("fallback").checked; commit(); };
$("fonts").onchange = (e) => { s.font = (e.target as HTMLInputElement).value as FontId; commit(); };
$("ahead").oninput = () => { s.ahead = aheadOf(Number($("ahead").value)); $("ahead-value").textContent = String(s.ahead); commit(); };
$("glossary-edit").onchange = () => { s.editGlossary = $("glossary-edit").checked; commit(); };

// --- quality: the background page downloads a model when its switch turns on (settings change) and reports under the `jocr` / `erase` key
const mb = (n: number) => (n / 1e6).toFixed(0);
/** One status line under a switch: `ready` says what a downloaded model does; `more` follows it (a second model's line). */
function showModel(id: string, status: MangaStatus | undefined, on: boolean, ready: string, more = "") {
  const el = $(id);
  const text = status?.state === "ready" ? ready + more
    : status?.state === "downloading" ? `Downloading ${mb(status.done)} of ${mb(status.total)} MB…`
    : status?.state === "removed" ? (on ? "Starting the download…" : "Downloaded model removed.")
    : status?.state === "error" ? `Download failed: ${status.error}. Switch it off and on to try again.`
    : on ? "Starting the download…" : "";
  el.textContent = text;
  el.hidden = !text || (!on && status?.state !== "ready" && status?.state !== "removed");
  el.classList.toggle("bad", status?.state === "error");
}
let jocr: MangaStatus | undefined;
const showJocr = () => showModel("jocr-status", jocr, s.betterJapaneseOcr, "Downloaded; sessions load when a bubble needs them and are released after a minute idle.");
$("jocr").onchange = () => {
  s.betterJapaneseOcr = $("jocr").checked;
  if (!s.betterJapaneseOcr) { s.bestJapaneseOcr = false; $("bjocr").checked = false; } // the sub-switch needs the model
  $("bjocr").disabled = !s.betterJapaneseOcr;
  if (s.betterJapaneseOcr && jocr?.state === "error") jocr = undefined;
  showJocr(); commit();
};
$("bjocr").onchange = () => { s.bestJapaneseOcr = s.betterJapaneseOcr && $("bjocr").checked; commit(); };
$("erase").onchange = () => { s.betterErase = $("erase").checked; if (s.betterErase && erase?.state === "error") erase = undefined; showErase(); commit(); };
// the second model of Better erase (text mask) downloads only when the first see-through caption needs it
let erase: EraseStatus | undefined;
const showErase = () => {
  const t = erase?.text;
  const more = t?.state === "downloading" ? ` Text-mask model: downloading ${mb(t.done)} of ${mb(t.total)} MB…`
    : t?.state === "ready" ? " Text-mask model: downloaded."
    : t?.state === "error" ? ` Text-mask model failed: ${t.error}.`
    : " Text-mask model: downloads when first needed.";
  showModel("erase-status", erase, s.betterErase, "Downloaded; cleans up text over art with LaMa, released after a minute idle.", more);
};

// --- display: one radio per font, each previewed in its own face (a <select> can't style its options on Android)
document.head.append(Object.assign(document.createElement("style"), {
  textContent: Object.keys(FACES).map((name) => faceCss(name, `fonts/${FACES[name]!.file}`)).join("\n"),
}));
async function renderFonts() {
  // Anime Ace ships only in a personal build with your own copy; Wild Words is in FONT_IDS only when the build bundles it (see settings.ts)
  const animeAce = await fetch(`fonts/${FACES.TLAA!.file}`).then((r) => r.ok, () => false);
  $("fonts").replaceChildren(...FONT_IDS.map((id) => {
    const f = FONTS[id];
    const label = document.createElement("label"), input = document.createElement("input"), text = document.createElement("span");
    const name = document.createElement("b"), sample = document.createElement("span");
    label.className = "font";
    Object.assign(input, { type: "radio", name: "font", value: id, checked: id === s.font });
    name.textContent = id === "scanlation" ? `Official look (${animeAce ? "Anime Ace" : "Bubblegum Sans"})` : f.label;
    sample.className = "sample";
    sample.textContent = "Wait a sec? A huge rock monster…";
    sample.style.cssText = `font-family:${f.stack},sans-serif;font-weight:${f.weight};${f.caps ? "text-transform:uppercase" : ""}`;
    text.append(name, sample);
    label.append(input, text);
    return label;
  }));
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
    $("site").textContent = `On ${new URL(tab.url).hostname}`;
    $("site-hint").textContent = "Translate manhwa on every page of this site.";
    enabled.disabled = false;
  }
  const data = await browser.storage.local.get(enabledKey ? ["settings", "jocr", "erase", enabledKey, errorKey!] : ["settings", "jocr", "erase"]);
  s = normalize(data.settings);
  $("fallback").checked = s.fallback;
  $("ahead").value = String(s.ahead);
  $("ahead-value").textContent = String(s.ahead);
  $("glossary-edit").checked = s.editGlossary;
  $("jocr").checked = s.betterJapaneseOcr;
  $("bjocr").checked = s.bestJapaneseOcr;
  $("bjocr").disabled = !s.betterJapaneseOcr;
  $("erase").checked = s.betterErase;
  jocr = data.jocr as MangaStatus | undefined;
  showJocr();
  erase = data.erase as EraseStatus | undefined;
  showErase();
  await renderFonts();
  render();
  if (enabledKey) { enabled.checked = data[enabledKey] === true; showError(String(data[errorKey!] || "")); }
  await refreshChatgpt();
}
void load().catch((e) => showError(String(e)));

// --- storage: the cached page translations (storage.local rows with their patches), the glossaries (`gloss:` rows) and the downloaded models (IndexedDB)
const mb1 = (n: number) => `${(n / 1e6).toFixed(1)} MB`;
let sizing = false, sizeAgain = false;
async function refreshSizes() {
  if (sizing) { sizeAgain = true; return; }
  sizing = true;
  try {
    do {
      sizeAgain = false;
      const local = browser.storage.local, all = local.getKeys ? await local.getKeys() : Object.keys(await local.get(null));
      // getBytesInUse is not on every Firefox: without it the size is the JSON length of the rows
      const usage = async (keys: string[]) => !keys.length ? 0 : local.getBytesInUse ? await local.getBytesInUse(keys) : JSON.stringify(await local.get(keys)).length;
      const glossaries = all.filter(isGlossaryKey);
      $("pages-size").textContent = `Translated pages: ${mb1(await usage(pageKeys(all)))}`;
      $("glossary-size").textContent = `Glossaries: ${glossaries.length} series, ${((await usage(glossaries)) / 1e3).toFixed(1)} KB`;
      $("models-size").textContent = `Downloaded models: ${mb1(await storedModelBytes())}`;
    } while (sizeAgain);
  } catch { $("pages-size").textContent = "Translated pages: size unavailable"; }
  finally { sizing = false; }
}
void refreshSizes();
$("clear-pages").onclick = async () => {
  if (!confirm("Delete all saved page translations? Those pages are translated again when you open them. Your glossaries stay.")) return;
  const button = $("clear-pages");
  button.disabled = true;
  try { await ask({ type: "clear-pages" }); } catch (e) { showError(String(e)); }
  button.disabled = false;
  await refreshSizes();
};
$("clear-glossaries").onclick = async () => {
  if (!confirm("Delete the glossaries of all series, including the names you fixed? New pages start with an empty glossary.")) return;
  const button = $("clear-glossaries");
  button.disabled = true;
  try { await ask({ type: "clear-glossaries" }); } catch (e) { showError(String(e)); }
  button.disabled = false;
  await refreshSizes();
};

enabled.onchange = async () => {
  if (!enabledKey) return;
  await browser.storage.local.set({ [enabledKey]: enabled.checked, [errorKey!]: "" });
  showError("");
};
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (enabledKey && changes[enabledKey]) enabled.checked = changes[enabledKey]?.newValue === true;
  if (errorKey && changes[errorKey]) showError(String(changes[errorKey]?.newValue || ""));
  if (changes.chatgpt || changes.chatgptSignedIn || changes.chatgptLoginError) void refreshChatgpt();
  if (changes.erase) { erase = changes.erase.newValue as EraseStatus | undefined; showErase(); }
  if (changes.jocr) { jocr = changes.jocr.newValue as MangaStatus | undefined; showJocr(); }
  if (changes.erase || changes.jocr) void refreshSizes(); // a model finished downloading or was removed
});
