// Content script: pick reading-sized images near the viewport (up to ~8 screens ahead), send them to the
// background, and overlay each translated unit: a cleaned patch or solid box over the original text, the English
// fitted on top. Floating bar: auto on/off (remembered per site) and show-original.
import "./ext";
import type { TranslateReply } from "./ext";
import type { Unit } from "./pipeline";

type State = "working" | "done" | "error";
const state = new WeakMap<HTMLImageElement, State>();
const layers = new Map<HTMLImageElement, { layer: HTMLDivElement; units: Unit[] }>();
const autoKey = `auto:${location.hostname}`;
let auto = false, caps = false, inFlight = 0, done = 0, lastError = "";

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
.tl-bar button{border:0;border-radius:18px;padding:8px 12px;background:#222c;color:#fff;box-shadow:0 1px 4px #0006}
.tl-bar button.tl-on{background:#c2185bdd}`;
document.documentElement.append(style);

// --- floating bar
const bar = document.createElement("div");
bar.className = "tl-bar";
const autoBtn = document.createElement("button"), origBtn = document.createElement("button");
origBtn.textContent = "Original";
bar.append(origBtn, autoBtn);
document.documentElement.append(bar);
function paint() {
  autoBtn.className = auto ? "tl-on" : "";
  autoBtn.textContent = !auto ? "TL off" : lastError ? "TL ⚠" : inFlight ? `TL … ${done}` : `TL ✓ ${done}`;
  autoBtn.title = lastError;
}
autoBtn.onclick = async () => {
  if (lastError && auto) { alert(`Translator: ${lastError}`); lastError = ""; }
  else { auto = !auto; await browser.storage.local.set({ [autoKey]: auto }); }
  paint();
};
origBtn.onclick = () => {
  origBtn.classList.toggle("tl-on");
  for (const { layer } of layers.values()) layer.classList.toggle("tl-hidden", origBtn.classList.contains("tl-on"));
};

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
  Object.assign(l.layer.style, { left: `${img.offsetLeft}px`, top: `${img.offsetTop}px`, width: `${img.offsetWidth}px`, height: `${img.offsetHeight}px` });
  for (const el of l.layer.querySelectorAll<HTMLDivElement>(".tl-text")) fit(el, el.firstElementChild as HTMLSpanElement);
}
const resized = new ResizeObserver((entries) => { for (const e of entries) place(e.target as HTMLImageElement); });

function render(img: HTMLImageElement, units: Unit[]) {
  const W = img.naturalWidth, H = img.naturalHeight;
  const layer = document.createElement("div");
  layer.className = `tl-layer${caps ? " tl-caps" : ""}${origBtn.classList.contains("tl-on") ? " tl-hidden" : ""}`;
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
  layers.set(img, { layer, units });
  resized.observe(img);
  place(img);
}

// --- queue: every second, visible/nearby images first; the background works one at a time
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
  state.set(img, "working");
  img.loading = "eager"; // Browser lazy loading must not leave a queued translation waiting for an image forever.
  inFlight++;
  paint();
  try {
    const r = (await browser.runtime.sendMessage({ type: "translate", src: srcOf(img), page: location.href })) as TranslateReply;
    if ("error" in r) { state.set(img, "error"); lastError = r.error; return; }
    if (!img.complete || !img.naturalWidth) await new Promise((res) => img.addEventListener("load", res, { once: true }));
    render(img, r.units);
    state.set(img, "done");
    done++;
  } catch (e) {
    state.set(img, "error");
    lastError = String(e);
  } finally {
    inFlight--;
    paint();
  }
}
setInterval(() => {
  if (!auto || document.hidden || lastError) return;
  // pages translate in parallel in the background (context is original text), so keep several in flight
  for (const img of candidates().slice(0, Math.max(0, 4 - inFlight))) void work(img);
}, 1000);

browser.storage.local.get([autoKey, "settings"]).then((s) => {
  auto = s[autoKey] === true;
  caps = (s.settings as { caps?: boolean } | undefined)?.caps === true;
  paint();
});
