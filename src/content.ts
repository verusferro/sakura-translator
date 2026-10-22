// Content script: translate reading-sized images near the viewport on enabled sites.
import "./ext";
import type { TranslateReply } from "./ext";
import type { Unit } from "./pipeline";
import { siteKey } from "./settings";

type State = "working" | "done" | "error";
let state = new WeakMap<HTMLImageElement, State>();
const layers = new Map<HTMLImageElement, HTMLDivElement>();
let currentPage = location.href.split("#")[0];
let enabledKey = siteKey(currentPage), errorKey = `error:${currentPage}`;
let auto = false, paused = false, original = false, caps = false, inFlight = 0, done = 0, lastError = "";

const style = document.createElement("style");
style.textContent = `
@font-face{font-family:TLCN;font-weight:700;src:url(${browser.runtime.getURL("fonts/ComicNeue-Bold.woff2")})}
@font-face{font-family:TLWW;src:url(${browser.runtime.getURL("fonts/WildWords-Roman.ttf")})}
.tl-layer{position:absolute;pointer-events:none;z-index:2147483000;overflow:hidden}
.tl-layer.tl-hidden{display:none}
.tl-patch{position:absolute;background-size:100% 100%}
.tl-text{position:absolute;display:flex;align-items:center;justify-content:center}
.tl-text span{font:700 16px TLCN,'Comic Neue',sans-serif;line-height:1.12;text-align:center;text-wrap:balance;overflow-wrap:break-word}
.tl-caps .tl-text span{font-family:TLWW,TLCN,sans-serif;font-weight:400;text-transform:uppercase;line-height:1.05}
.tl-text span.tl-chat{white-space:pre-line;text-align:left;text-wrap:wrap}
.tl-bar{position:fixed;right:10px;bottom:70px;z-index:2147483001;display:flex;gap:6px;font:600 14px sans-serif}
.tl-bar[hidden]{display:none}
.tl-bar button{border:0;border-radius:18px;padding:8px 12px;background:#222c;color:#fff;box-shadow:0 1px 4px #0006}
.tl-bar button.tl-on{background:#c2185bdd}
`;
document.documentElement.append(style);

// Shown only after the popup enables this site. TL pauses this tab; Original hides existing overlays.
const bar = document.createElement("div");
bar.className = "tl-bar";
bar.hidden = true;
const autoBtn = document.createElement("button"), origBtn = document.createElement("button");
autoBtn.type = origBtn.type = "button";
origBtn.textContent = "Original";
bar.append(origBtn, autoBtn);
document.documentElement.append(bar);
function paint() {
  bar.hidden = !auto;
  autoBtn.className = auto && !paused ? "tl-on" : "";
  autoBtn.textContent = paused ? "TL off" : lastError ? "TL ⚠" : inFlight ? `TL … ${done}` : `TL ✓ ${done}`;
  autoBtn.title = lastError || (paused ? "Resume translation on this page" : "Pause translation on this page");
  autoBtn.setAttribute("aria-pressed", String(auto && !paused));
  origBtn.classList.toggle("tl-on", original);
  origBtn.setAttribute("aria-pressed", String(original));
  for (const layer of layers.values()) layer.classList.toggle("tl-hidden", !auto || paused || original);
}
autoBtn.onclick = () => {
  if (lastError && !paused) {
    alert(`Translator: ${lastError}`);
    lastError = "";
    for (const img of document.images) if (state.get(img) === "error") state.delete(img);
  } else paused = !paused;
  paint();
};
origBtn.onclick = () => { original = !original; paint(); };

// --- overlay
const pct = (v: number, of: number) => `${(v / of) * 100}%`;
function fit(box: HTMLDivElement, span: HTMLSpanElement) {
  let lo = 6, hi = 64;
  while (hi - lo > 0.5) {
    const mid = (lo + hi) / 2;
    span.style.fontSize = `${mid}px`;
    if (span.scrollHeight <= box.clientHeight && span.scrollWidth <= box.clientWidth) lo = mid;
    else hi = mid;
  }
  // Leave breathing room like the source lettering instead of filling every usable pixel.
  span.style.fontSize = `${lo * (box.dataset.kind === "narration" ? 0.9 : 0.8)}px`;
}
function place(img: HTMLImageElement) {
  const l = layers.get(img);
  if (!l) return;
  Object.assign(l.style, { left: `${img.offsetLeft}px`, top: `${img.offsetTop}px`, width: `${img.offsetWidth}px`, height: `${img.offsetHeight}px` });
  for (const el of l.querySelectorAll<HTMLDivElement>(".tl-text")) fit(el, el.firstElementChild as HTMLSpanElement);
}
const resized = new ResizeObserver((entries) => { for (const e of entries) place(e.target as HTMLImageElement); });

function render(img: HTMLImageElement, units: Unit[]) {
  const W = img.naturalWidth, H = img.naturalHeight;
  const layer = document.createElement("div");
  layer.className = `tl-layer${caps ? " tl-caps" : ""}${auto && !paused && !original ? "" : " tl-hidden"}`;
  for (const u of units) {
    const patch = document.createElement("div");
    patch.className = "tl-patch";
    Object.assign(patch.style, { left: pct(u.box.x1, W), top: pct(u.box.y1, H), width: pct(u.box.x2 - u.box.x1, W), height: pct(u.box.y2 - u.box.y1, H) });
    if (u.patch) patch.style.backgroundImage = `url("${u.patch}")`;
    // inline !important: dark-mode extensions (Dark Reader) override inline colours with their own !important rules
    else { patch.style.setProperty("background", `rgb(${u.bg})`, "important"); patch.style.borderRadius = "6px"; }
    const text = document.createElement("div");
    text.className = "tl-text";
    text.dataset.kind = u.kind;
    // centre the English on the original lettering, which sits centred in its bubble; the detected bubble box can
    // include a tail or a neighbouring bubble, and centring on it pushed text towards the bottom. Clip to the area.
    const cx = (u.box.x1 + u.box.x2) / 2, cy = (u.box.y1 + u.box.y2) / 2;
    const hw = Math.max((u.box.x2 - u.box.x1) / 2, Math.min(cx - u.area.x1, u.area.x2 - cx));
    const hh = Math.max((u.box.y2 - u.box.y1) / 2, Math.min(cy - u.area.y1, u.area.y2 - cy));
    Object.assign(text.style, { left: pct(cx - hw, W), top: pct(cy - hh, H), width: pct(2 * hw, W), height: pct(2 * hh, H) });
    const span = document.createElement("span");
    // no line break inside hyphenated names and stutters ("Seo-" / "a.", "W-" / "what")
    span.textContent = u.en.replace(/(\p{L})-(?=\p{L})/gu, "$1\u2011");
    if (u.chat) span.className = "tl-chat";
    // a soft outline in the surface color keeps text readable where it spreads past the patch
    span.style.setProperty("color", `rgb(${u.fg})`, "important");
    span.style.setProperty("text-shadow", `0 0 2px rgb(${u.bg}),0 0 2px rgb(${u.bg})`, "important");
    text.append(span);
    layer.append(patch, text);
  }
  img.after(layer);
  layers.set(img, layer);
  resized.observe(img);
  place(img);
}

// --- queue: every second, visible/nearby images first
const srcOf = (img: HTMLImageElement) => img.currentSrc || img.src || img.dataset.src || "";
function candidates() {
  const vw = document.documentElement.clientWidth;
  return [...document.images]
    .filter((img) => {
      if (state.has(img) || !/^https?:/.test(srcOf(img)) || img.clientWidth < Math.min(400, vw * 0.6)) return false;
      const { top, bottom } = img.getBoundingClientRect();
      // ~8 screens ahead keeps translation (6–17 s per image) in front of normal reading without chasing the far end
      return bottom > 0 && top < innerHeight * 8;
    })
    .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
}
async function work(img: HTMLImageElement) {
  const page = location.href, activePage = currentPage, activeErrorKey = errorKey;
  state.set(img, "working");
  img.loading = "eager"; // Browser lazy loading must not leave queued translation waiting for an image forever.
  inFlight++;
  paint();
  try {
    const r = (await browser.runtime.sendMessage({ type: "translate", src: srcOf(img), page })) as TranslateReply;
    if (currentPage !== activePage) return;
    if ("error" in r) {
      state.set(img, "error"); lastError = r.error;
      await browser.storage.local.set({ [activeErrorKey]: r.error });
      return;
    }
    if (!img.complete || !img.naturalWidth) await new Promise((res) => img.addEventListener("load", res, { once: true }));
    if (currentPage !== activePage) return;
    render(img, r.units);
    state.set(img, "done");
    done++;
    if (!lastError) await browser.storage.local.set({ [activeErrorKey]: "" });
  } catch (e) {
    if (currentPage !== activePage) return;
    state.set(img, "error"); lastError = String(e);
    await browser.storage.local.set({ [activeErrorKey]: String(e) });
  } finally {
    inFlight--;
    paint();
  }
}
setInterval(() => {
  const page = location.href.split("#")[0];
  if (page !== currentPage) {
    currentPage = page;
    const key = siteKey(page), changedSite = key !== enabledKey;
    enabledKey = key; errorKey = `error:${page}`;
    lastError = ""; paused = false; original = false; done = 0;
    for (const [img, layer] of layers) { resized.unobserve(img); layer.remove(); }
    layers.clear(); state = new WeakMap();
    if (auto && !changedSite) void browser.storage.local.set({ [errorKey]: "" });
    if (changedSite) {
      auto = false;
      void browser.storage.local.get(key).then((s) => {
        if (currentPage === page) { auto = s[key] === true; paint(); }
      });
    }
    paint();
    return;
  }
  if (!auto || paused || document.hidden || lastError) return;
  // Pages translate in parallel in the background, with original-language context.
  for (const img of candidates().slice(0, Math.max(0, 4 - inFlight))) void work(img);
}, 1000);

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes[enabledKey]) {
    auto = changes[enabledKey]!.newValue === true;
    if (auto) lastError = "";
    else { paused = false; original = false; }
    paint();
  }
  if (changes.settings) {
    caps = (changes.settings.newValue as { caps?: boolean } | undefined)?.caps === true;
    for (const layer of layers.values()) layer.classList.toggle("tl-caps", caps);
  }
});
const initialPage = currentPage, initialKey = enabledKey;
browser.storage.local.get([initialKey, "settings"]).then((s) => {
  if (currentPage === initialPage) {
    auto = s[initialKey] === true;
    if (auto) void browser.storage.local.set({ [errorKey]: "" });
    paint();
  }
  caps = (s.settings as { caps?: boolean } | undefined)?.caps === true;
});
