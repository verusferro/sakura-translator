// Content script: translate reading-sized images near the viewport on enabled sites.
// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.
import "./ext";
import type { MoreReply, PatchReply, Side, TranslateReply } from "./ext";
import { series } from "./series";
import type { Unit } from "./pipeline";
import { airFor, AIR_DEFAULT, centred, ellipseRegion, englishBreaks, fillSize, largest, layoutAt, layoutChat, letteringEm, OUTLINE, overflowBy, REACH, rectRegion, ringColour, settle, sharedSizes, spanRegion, squeeze, tightest, turn, turnedRoom, widen, type Layout, type Metrics, type Region } from "./typeset";
import { aheadOf, DEFAULTS, FACES, FONT_IDS, FONTS, fontSpec, isUserFont, siteKey, userFace, userFontsOf, userKey, voiceOf, VOICES, voicesOf, type FontId, type FontSpec, type UserFont } from "./settings";
import { fromBase64 } from "./fontfile";
import { hiddenAhead, newOwner, nextReader, PAGE_MIN_ASPECT, PAGE_MIN_WIDTH, pagesAhead, pagesLabel, pagesReached, readerImage, readingOrder, sourceKind, type Box } from "./reader";
import { respellUnit, type Rename } from "./glossary";
import { backgroundFills, backgroundUrl } from "./pageimage";
import { JOIN_EDGE, joinRows } from "./join";
import { pressGesture } from "./press";
import { barAtOf, barKey, DRAG_PX, EDGE, snap, topFor, type BarAt } from "./bar-place";
import { glossaryCss, glossaryUi } from "./glossary-panel";

// A page of the comic: an <img>, a <canvas> a viewer draws its pages on, or an element that paints
// one page as an inline CSS background picture (strict: one public URL, no children, portrait box).
type PageEl = HTMLImageElement | HTMLCanvasElement | HTMLElement;
const isCanvas = (el: PageEl): el is HTMLCanvasElement => el.localName === "canvas";
const isImg = (el: PageEl): el is HTMLImageElement => el.localName === "img" || !el.localName;
type Background = { src: string; w: number; h: number };
const backgrounds = new WeakMap<HTMLElement, Background>();
function backgroundOf(el: HTMLElement): Background | undefined {
  const src = backgroundUrl(el.style?.backgroundImage);
  if (!src) return;
  const known = backgrounds.get(el);
  if (known?.src === src) return known;
  const info: Background = { src, w: 0, h: 0 };
  backgrounds.set(el, info);
  const probe = new Image();
  probe.onload = () => {
    if (backgrounds.get(el) !== info) return;
    info.w = probe.naturalWidth;
    info.h = probe.naturalHeight;
    nudge();
  };
  probe.src = src;
  return info;
}
const widthOf = (el: PageEl) => isCanvas(el) ? el.width : isImg(el) ? el.naturalWidth : backgroundOf(el)?.w ?? 0;
const heightOf = (el: PageEl) => isCanvas(el) ? el.height : isImg(el) ? el.naturalHeight : backgroundOf(el)?.h ?? 0;
type State = "working" | "done" | "error";
let state = new WeakMap<PageEl, State>();
const layers = new Map<PageEl, HTMLDivElement>();
// Single-page readers swap `src` on one <img> without a URL change: state, layers and replies belong to the source they were made for.
const sources = new WeakMap<PageEl, string>();
const unreadable = new Error("Reading image failed");
// Foreground translations awaiting their reply, by image. An entry leaves when its reply is in or its image is abandoned (then the call is stale).
const working = new Map<PageEl, { src: string; ask: string; offScreen?: boolean }>();
const newAsk = () => `${Date.now()}.${Math.random()}`; // a request's own id, unique across tabs
let currentPage = location.href.split("#")[0]!;
let enabledKey = siteKey(currentPage), errorKey = `error:${currentPage}`;
let auto = false, paused = false, original = false, font: FontId = DEFAULTS.font, lastError = "";
const translated = new Set<string>(); // the sources of the pages translated on this address, each once however often it is shown
let reachedShown = 0;
const reached = () => translated.size && pagesReached(translated, pagesOnPage().map(({ el, box }) => ({ el: sources.get(el) ?? "", box })), { width: document.documentElement.clientWidth, height: innerHeight });
// "translate again" (long press on TL): "run" from the press until the new overlay is up, "done" for about 2 s after (see work(), settleRedo)
let redo: "" | "run" | "done" = "";
// Speculation, look-ahead and new work run only while the site is on, not paused, the tab shown and no error standing.
const active = () => auto && !paused && !document.hidden && !lastError;
let locked = false; // a page-sized canvas here cannot be read (`sigOf`)
/** What the TL button warns of: an error, or a site with nothing but unreadable pages (which stops no other image). */
const trouble = () => lastError || (locked && !translated.size && !working.size ? "This site draws its pages in a way Chrome does not let extensions read. Firefox can." : "");
// The lettering font and the look-ahead have their own storage keys: the content script never reads the settings (provider keys).
// An imported font is the one asked for only while it is in the `userFonts` list and its bytes read (`broken`: the ones that didn't, until the
// list changes again, e.g. a re-import); `wanted` and `wantedVoices` are the stored choices, kept for when the list changes.
let userFonts: UserFont[] = [], wanted: unknown, wantedVoices: unknown;
const broken = new Set<string>();
const usable = (v: unknown): FontId | undefined => FONT_IDS.find((id) => id === v) ?? (isUserFont(v) && !broken.has(v) && userFonts.some((f) => f.id === v) ? v : undefined);
const fontOf = (v: unknown): FontId => usable(v) ?? DEFAULTS.font;
let moreVoices = DEFAULTS.pictures;
/** The font a unit is lettered in: its voice's own. A stored page keeps the voices heard from its pictures; they show only while "More voices" is on. */
const fontFor = ({ voice, ...u }: Pick<Unit, "kind" | "emphasis" | "voice">): FontId => { const v = voiceOf(moreVoices && voice ? { ...u, voice } : u); return v ? usable(voicesOf(wantedVoices, wanted)[v]) ?? DEFAULTS.voices[v] : font; };
let lookahead = DEFAULTS.ahead; // pages translated ahead of the one on screen: strips, hidden pages of a single-page reader, linked next pages; 0 = none
let glossaryOn = false; // the "Edit glossary on pages" switch (own storage key `editGlossary`, like the font and the look-ahead)

// Line-height ratios live in FONTS, settings.ts (an imported font's in its `userFonts` entry): typeset.ts breaks lines for exactly the CSS pitch. The style and
// the bar are built detached and joined to the page by paint() once its site is enabled: on other pages nothing shows the extension is there. TEXT_STROKE: the
// lettering's CSS stroke, and the share of the size layout reserves around free text (`effectShare`). BG_RING: the ring in the page's background colour over
// rebuilt art. Rendering weights, sizes of a drawing with no pass or fail: no test or pair isolates them, and none is a cut-off.
const TEXT_STROKE = 0.035, BG_RING = 0.09;
const style = document.createElement("style");
style.textContent = `
.tl-layer{position:absolute;pointer-events:none;z-index:2147483000;overflow:hidden}
.tl-layer.tl-hidden{display:none}
.tl-patch{position:absolute;background-size:100% 100%}
.tl-text{position:absolute;white-space:pre;text-align:center;transform:translate(-50%,-50%);font-family:var(--ff);font-weight:var(--fw);font-size:calc(var(--u,1px)*var(--s,16));line-height:var(--lh);-webkit-text-stroke:${TEXT_STROKE}em currentColor}
.tl-text[data-g]::after{content:attr(data-g);content:attr(data-g)/"";position:absolute;inset:0;white-space:pre;background:var(--g) 0 0/var(--gs,100% 100%);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent!important;-webkit-text-stroke-color:transparent!important;text-shadow:none!important}
.tl-text.tl-caps{text-transform:uppercase}
.tl-text.tl-chat{text-align:left;transform:translate(0,-50%)}
.tl-bar{position:fixed;right:10px;bottom:calc(10px + env(safe-area-inset-bottom, 0px));z-index:2147483001;display:flex;gap:6px;font:600 14px sans-serif}
.tl-bar button{border:0;border-radius:18px;padding:8px 12px;background:#222c;color:#fff;box-shadow:0 1px 4px #0006;font-variant-numeric:tabular-nums;-webkit-user-select:none;user-select:none;touch-action:none}
.tl-bar button.tl-on{background:#fdb8ca;color:#4a1026}
${glossaryCss}
.tl-bar,.tl-bar button,.tl-gl,.tl-gl input,.tl-gl button{font-family:"TL UI",sans-serif}`;
// The bar's and the name list's face, the options page's own (Nunito): sent to the page as data like the lettering faces (see `faces`), once the bar is up. The system font shows until then, and if it fails.
let uiFace: Promise<unknown> | undefined;
const loadUiFace = () => uiFace ??= fetch(browser.runtime.getURL("fonts/Nunito-Latin.woff2")).then((r) => r.arrayBuffer()).then((b) => new FontFace("TL UI", b, { weight: "400 800" }).load()).then((f) => document.fonts.add(f)).catch(() => undefined);

// An update of the extension puts its new script into open pages whose old script is dead but whose toolbar and lettering still stand: they would show under the new ones.
for (const old of document.querySelectorAll('.tl-layer[translate="no"],.tl-bar[translate="no"],.tl-gl[translate="no"]')) old.remove();
// Shown only after the popup enables this site. TL pauses this tab; Original hides existing overlays.
const bar = document.createElement("div");
bar.className = "tl-bar";
const autoBtn = document.createElement("button"), origBtn = document.createElement("button");
autoBtn.type = origBtn.type = "button";
origBtn.textContent = "Original";
// Spelling fixes saved from the glossary panel for the series on screen (dropped when the page moves to another series, see `tick`): applied at once to the text on screen (whole words, then every page is lettered afresh)
// and to pages that arrive later. Pages cached earlier keep their old spelling in storage until they are translated again.
const renames: Rename[] = [];
const englishOf = (u: Unit) => [u.en, ...(u.parts ?? []).map((p) => p.en), ...(u.rooms ?? []).map((p) => p.en)].join("\n");
function respell(units: Unit[]) {
  let changed = false;
  for (const u of units) { const v = respellUnit(u, renames); if (englishOf(v) !== englishOf(u)) { Object.assign(u, v); changed = true; } }
  return changed;
}
const glossary = glossaryUi((saved) => {
  renames.push(...saved);
  if (saved.length) for (const layer of layers.values()) if (respell(layerUnits.get(layer)!.units)) lettering(layer);
});
// Ours, already English: the browser's own page translation (Firefox "Translated from Spanish") must leave the bar and the name list alone, like the lettering (see newLayer).
bar.translate = glossary.panel.translate = false;
bar.append(glossary.button, origBtn, autoBtn);
function paint() {
  if (!auto || paused || document.hidden) stopReader();
  // a removed button sends its lost capture to the document, not the bar: the gesture ends here
  if (!auto) { if (drag) endGesture(false); bar.remove(); glossary.panel.remove(); } else if (!bar.isConnected) { document.documentElement.append(style, bar, glossary.panel); void loadUiFace(); placeBar(); }
  autoBtn.className = auto && !paused ? "tl-on" : "";
  let busy = working.size > 0;
  if (!busy) for (const img of layers.keys()) if (state.get(img) === "working") { busy = true; break; }
  const pages = pagesLabel(reachedShown = reached(), aheadReady, aheadTarget);
  autoBtn.textContent = paused ? "TL off" : trouble() ? "TL ⚠" : redo === "run" ? "TL ↻ Retranslating…" : redo === "done" ? "TL ✓ Retranslated" : busy ? `TL … ${pages}` : `TL ✓ ${pages}`;
  autoBtn.title = trouble() || (paused ? "Resume translation on this page" : "Pause translation on this page");
  autoBtn.setAttribute("aria-pressed", String(auto && !paused));
  glossary.button.hidden = !glossaryOn;
  if (!glossaryOn) glossary.hide();
  origBtn.classList.toggle("tl-on", original);
  origBtn.setAttribute("aria-pressed", String(original));
  for (const layer of layers.values()) for (const el of [layer, ...Object.values(layerUnits.get(layer)!.mirrors)]) el.classList.toggle("tl-hidden", !auto || paused || original);
}
// TL off lasts for this tab's visit to the site: next-page URL changes and full page loads keep it (the page's own
// sessionStorage is per tab and survives same-site navigation; storage may be blocked, then it lasts for this document).
const pauseKey = (site: string) => `sakura-translator-paused:${site}`;
function pausedFor(site: string) {
  try { return sessionStorage.getItem(pauseKey(site)) === "1"; } catch { return false; }
}
function setPaused(value: boolean) {
  paused = value;
  try { if (value) sessionStorage.setItem(pauseKey(enabledKey), "1"); else sessionStorage.removeItem(pauseKey(enabledKey)); } catch { /* per document only */ }
}
// Long press on TL translates the page most in view again (`work(img, true)`); the pill says so at once, before any network work.
function retranslate() {
  if (!auto || paused || lastError || redo === "run") return;
  let best: PageEl | undefined, most = 0;
  for (const img of layers.keys()) {
    if (state.get(img) !== "done" || sources.get(img) !== srcOf(img)) continue;
    const r = img.getBoundingClientRect(), seen = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)) * Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0));
    if (seen > most) { most = seen; best = img; }
  }
  if (!best) return;
  redo = "run";
  paint();
  void work(best, true);
}
/** The re-translation is over: its new overlay is up (ok: "Retranslated" stays about 2 s) or it failed (the normal ⚠ text or count). */
function settleRedo(ok: boolean) {
  redo = ok ? "done" : "";
  if (ok) setTimeout(() => { if (redo === "done") { redo = ""; paint(); } }, 2000);
  paint();
}
// Pointer events: the same code serves a finger and a mouse. A touch long press may also arrive as a contextmenu event; it is never shown.
const press = pressGesture(() => { if (drag) drag.held = true; retranslate(); }); // a press that has turned long no longer drags
let touching = false;
// The press timer starts and stops with the bar's one gesture (below), so a second finger can neither hold TL nor end another finger's hold.
autoBtn.addEventListener("contextmenu", (e) => { e.preventDefault(); if (touching) press.fire(); });
// The bar can be dragged by any of its buttons: a move past DRAG_PX follows the pointer, and on release the bar lands on the nearer side of the
// window at that height (bar-place.ts), saved for this site. One pointer owns a gesture from down to up; the pressed button captures it, so its
// own click still arrives and a mouse that slides over an iframe stays ours. A press that turned long (retranslate) does not drag, and the
// pointer click that ends a drag is no tap (a keyboard click, detail 0, always is). `touch-action:none` keeps a finger on the bar from
// scrolling or swiping the page.
let barAt: BarAt | undefined, dragged = false;
let drag: { id: number; x: number; y: number; dx: number; dy: number; moved: boolean; held: boolean } | undefined;
let pending: { at: BarAt | undefined } | undefined; // a place saved by another tab of this site while a press was going on here
const inset = (side: string) => `env(safe-area-inset-${side}, 0px)`;
function placeBar() {
  const b = bar.style, p = glossary.panel.style;
  if (!barAt) { b.left = b.right = b.top = b.bottom = p.left = p.right = p.top = p.bottom = p.maxHeight = p.width = ""; return; }
  const h = bar.offsetHeight || 34, side = `calc(${EDGE}px + ${inset(barAt.side)})`;
  // the phone's safe areas (a notch, the gesture bar) are kept clear as the default placement does
  b.top = `clamp(calc(${EDGE}px + ${inset("top")}), ${topFor(barAt, h, innerHeight)}px, calc(${innerHeight - h - EDGE}px - ${inset("bottom")}))`; b.bottom = "auto";
  b.left = p.left = barAt.side === "left" ? side : "auto";
  b.right = p.right = barAt.side === "right" ? side : "auto";
  p.width = `min(420px, calc(100vw - ${2 * EDGE}px - ${inset("left")} - ${inset("right")}))`;
  // the name list opens beside the bar as it now stands: below a bar in the top half of the window, above one in the bottom half, never taller than that room
  const r = bar.getBoundingClientRect(), below = (r.top + r.bottom) / 2 < innerHeight / 2, room = below ? innerHeight - r.bottom - 2 * EDGE : r.top - 2 * EDGE;
  p.top = below ? `${r.bottom + EDGE}px` : "auto";
  p.bottom = below ? "auto" : `${innerHeight - r.top + EDGE}px`;
  p.maxHeight = `min(70vh, 520px, calc(${Math.max(0, room)}px - ${inset(below ? "bottom" : "top")}))`;
}
addEventListener("resize", placeBar);
/** The gesture is over (released, cancelled, or the bar is going away); a place another tab saved meanwhile applies unless this one was dragged. */
function endGesture(moved: boolean) {
  drag = undefined;
  press.cancel();
  if (!moved && pending) { barAt = pending.at; placeBar(); }
  pending = undefined;
}
bar.addEventListener("pointerdown", (e) => {
  const button = (e.target as Element).closest("button");
  if (drag || e.button !== 0 || !button) return; // a second finger, or the gap between the buttons, starts nothing
  dragged = false;
  const r = bar.getBoundingClientRect();
  drag = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: e.clientX - r.left, dy: e.clientY - r.top, moved: false, held: false };
  button.setPointerCapture(e.pointerId);
  if (button === autoBtn) { touching = e.pointerType === "touch"; press.down(); }
});
bar.addEventListener("pointermove", (e) => {
  if (drag?.id !== e.pointerId || drag.held) return;
  if (!drag.moved) {
    if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < DRAG_PX) return;
    drag.moved = true;
    press.cancel(); // a drag is no long press
  }
  const b = bar.style;
  b.right = b.bottom = "auto";
  b.left = `${e.clientX - drag.dx}px`; b.top = `${e.clientY - drag.dy}px`;
});
const drop = (e: PointerEvent) => {
  if (drag?.id !== e.pointerId) return;
  const moved = drag.moved;
  endGesture(moved);
  if (!moved) return;
  dragged = true;
  const r = bar.getBoundingClientRect();
  barAt = snap(r.left + r.width / 2, r.top + r.height / 2, innerWidth, innerHeight);
  placeBar();
  void browser.storage.local.set({ [barKey(enabledKey)]: barAt });
};
for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const) bar.addEventListener(type, drop);
bar.addEventListener("click", (e) => { if (dragged && e.detail > 0) { dragged = false; e.stopPropagation(); e.preventDefault(); } }, true);
const loadBar = (key: string) => browser.storage.local.get(barKey(key)).then((s) => { if (key === enabledKey) { barAt = barAtOf(s[barKey(key)]); placeBar(); } });

autoBtn.onclick = () => {
  if (!press.tap()) return; // the click that ends a long press is not a tap
  if (trouble() && !paused) {
    alert(`Translator: ${trouble()}`);
    lastError = "";
    for (const img of document.querySelectorAll<PageEl>("img, canvas")) if (state.get(img) === "error") state.delete(img);
  } else setPaused(!paused);
  paint();
};
origBtn.onclick = () => { original = !original; paint(); };

// --- overlay
const pct = (v: number, of: number) => `${(v / of) * 100}%`;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const isBubble = (kind: string) => /^(?:speech|thought|shout|whisper)$/.test(kind);

// Canvas widths stand in for the DOM's: layout is computed once per unit and only the font-size scales on resize.
const WIDTH = new Map<string, Map<string, number>>(); // by font stack and case
const canvas = document.createElement("canvas").getContext("2d")!;
const specOf = (u: Unit): FontSpec => fontSpec(fontFor(u), userFonts);
function metrics(f: FontSpec): Metrics {
  const key = `${f.stack} ${f.caps}`, memo = WIDTH.get(key) ?? WIDTH.set(key, new Map()).get(key)!, spec = `${f.weight} 100px ${f.stack},sans-serif`;
  const measure = (word: string) => {
    let w = memo.get(word);
    if (w === undefined) { canvas.font = spec; w = canvas.measureText(f.caps ? word.toUpperCase() : word).width / 100; memo.set(word, w); }
    return w;
  };
  return { measure, space: measure(" "), lh: f.lh };
}
function styleFont(el: HTMLDivElement, f: FontSpec) {
  el.classList.toggle("tl-caps", f.caps);
  el.style.setProperty("--ff", `${f.stack},sans-serif`);
  el.style.setProperty("--fw", String(f.weight));
  el.style.setProperty("--lh", String(f.lh));
}
// The faces go to the page as data (a @font-face url() would put this profile's moz-extension://<uuid> in a stylesheet any page
// script can read) and only once a translation needs them. Canvas measures the fallback font until they are in.
const faces = new Map<string, Promise<unknown>>();
const face = (name: string) => faces.get(name) ?? faces.set(name, (async () => {
  const { file, weight, range } = FACES[name]!, r = await fetch(browser.runtime.getURL(`fonts/${file}`));
  if (!r.ok) throw new Error(`fonts/${file}: HTTP ${r.status}`);
  document.fonts.add(await new FontFace(name, await r.arrayBuffer(), { weight: String(weight), ...(range && { unicodeRange: range }) }).load());
})()).get(name)!;
// an imported font comes from storage (options page, "Import font"), not the extension's files; a failed load is forgotten, so it can be tried again
const userFaceOf = (id: UserFont["id"]) => faces.get(userFace(id)) ?? faces.set(userFace(id), (async () => {
  const key = userKey(id), data = (await browser.storage.local.get(key))[key];
  if (typeof data !== "string") throw new Error(`${id}: not stored`);
  document.fonts.add(await new FontFace(userFace(id), fromBase64(data)).load());
})().catch((e) => { broken.add(id); faces.delete(userFace(id)); fontsReady.delete(id); throw e; })).get(userFace(id))!;
const fontsReady = new Map<FontId, Promise<unknown>>();
function loadFonts(id: FontId) {
  if (!fontsReady.has(id)) {
    const timeout = Promise.withResolvers<void>();
    setTimeout(timeout.resolve, 3000); // a missing face (AnimeAce and WildWords are optional, an imported one may be gone) must not stall lettering
    const loads = isUserFont(id) ? [userFaceOf(id)] : FONTS[id].stack.split(",").map(face);
    fontsReady.set(id, Promise.race([Promise.allSettled(loads).then(() => WIDTH.clear()), timeout.promise])); // widths measured before the face was in are the fallback's
  }
  return fontsReady.get(id)!;
}
/** Every font in use is in: a face that turns out unreadable (`broken`) is replaced by another, which is waited for too. */
async function fontReady() {
  const inUse = () => [font, ...VOICES.map((v) => fontFor({ kind: v, ...(v === "shout" && { emphasis: true as const }), ...((v === "cry" || v === "monster" || v === "typed") && { voice: v }) }))];
  await Promise.all(inUse().map(loadFonts));
  font = fontOf(wanted);
  await Promise.all(inUse().map(loadFonts));
}

// Centre and half-extent of where the English may go. The detected bubble box can include a tail or a neighbouring
// bubble, so the block is centred on the original lettering and only extends as far as the area allows on each side.
function extent(u: Unit, W: number, H: number) {
  // lettering with a glow is centred on the rows of its face (`LetterStyle.ink`): the unit's box is the erased glow, which reaches further below or above the glyphs than the other way
  const b = u.box, a = u.area, f = u.style?.ink ?? b, cx = (b.x1 + b.x2) / 2, cy = (f.y1 + f.y2) / 2;
  const hw = Math.max((b.x2 - b.x1) / 2, Math.min(cx - a.x1, a.x2 - cx)), hh = Math.max((b.y2 - b.y1) / 2, Math.min(cy - a.y1, a.y2 - cy));
  const [top, bottom] = walls(u, H);
  return { cx, cy, hw: Math.min(hw, cx, W - cx), hh: Math.min(hh, cy - top, bottom - cy) };
}
/** The rows the lettering of `u` may not pass: the image's edges, or further where the unit itself reaches past one (a balloon on the join of a sliced strip is read with the neighbour's rows). */
const walls = (u: Unit, H: number): [top: number, bottom: number] => [Math.min(0, u.box.y1, u.area.y1), Math.max(H, u.box.y2, u.area.y2)];
// The docs of the constants below read as the legend at the top of typeset.ts does ("A+B/C+D pages", "user -10% / +10%": after / before better+preferred, 'before' = the value in the code).
/**
 * The room of a bubble with no measured interior (`regionOf`): the ellipse inscribed in its area at `share` of the half-extents, `air` of the half-width kept off
 * its edge (bigger would leave rectangular captions, which are labelled speech too).
 */
const ELLIPSE = { share: 0.95, air: 0.03 };
/** Inset of a caption's lettering rectangle from its container, left and right, as a share of the container's width: it keeps the text off the caption's frame. Size. */
const CAPTION_INSET = 0.04;
/** When a measured interior's centroid lies outside its spans (a C), rows wider than this share of the widest row are the roomy band the block is re-centred in. */
const ROOMY_ROW = 0.6;
function regionOf(u: Unit, W: number, H: number, airShare = AIR_DEFAULT, shortText = false): Region {
  if (u.interior) {
    const { y0, step, spans } = u.interior;
    let sw = 0, sx = 0, sy = 0, widest = 0, rows = 0;
    spans.forEach(([l, r], i) => {
      if (r <= l) return;
      sw += r - l; sx += ((r - l) * (l + r)) / 2; sy += (r - l) * (y0 + (i + 0.5) * step);
      widest = Math.max(widest, r - l); rows++;
    });
    if (sw) {
      // breathing room off the outline, a share of the bubble's smaller side
      const air = airFor(airShare, Math.min(widest, rows * step), widest, shortText);
      const region = spanRegion(y0, step, spans, sx / sw, sy / sw, air);
      if (region.half(sy / sw, sy / sw)) return region;
      // A concave/joined interior's centroid can lie outside its spans. Centre in the middle of its longest run of roomy rows instead.
      let from = 0, len = 0;
      for (let i = 0, start = 0; i <= spans.length; i++) {
        if (i < spans.length && spans[i]![1] - spans[i]![0] > widest * ROOMY_ROW) continue;
        if (i - start > len) { len = i - start; from = start; }
        start = i + 1;
      }
      if (!len) return region;
      const [l, r] = spans[from + ((len - 1) >> 1)]!;
      return spanRegion(y0, step, spans, clamp(sx / sw, l + air + 1, r - air - 1), y0 + (from + len / 2) * step, air);
    }
  }
  // A caption's layout area is the container, not the (possibly larger) OCR/erase rectangle.
  // Keep its full height and centre even when vertical source lettering sits off to one side.
  if (!isBubble(u.kind) && !u.chat) {
    const a = u.area, ax = (a.x2 - a.x1) * CAPTION_INSET;
    return rectRegion(Math.max(0, a.x1 + ax), a.y1, Math.min(W, a.x2 - ax), a.y2);
  }
  const { cx, cy, hw, hh } = extent(u, W, H);
  // a speech bubble is an oval whose outline we can't see: letter inside the ellipse inscribed in its area (bigger would
  // leave rectangular captions, which are labelled speech too). A chat panel without a measured interior fills a rectangle.
  if (isBubble(u.kind) && !u.chat) return ellipseRegion(cx, cy, hw * ELLIPSE.share, hh * ELLIPSE.share, hw * ELLIPSE.air);
  return rectRegion(cx - hw, cy - hh, cx + hw, cy + hh);
}

type Placed = { u: Unit; /** the glyphs' share of their width (`SQUEEZE_MIN`) */ q: number; lay: Layout; cx: number; cy: number; bottom: number; stroke: boolean; /** turned about its middle like the original (radians, clockwise) */ tilt: number; /** a row whose English has no readable size in it: the original stays */ drawn?: true; /** a row aligned to its list's edge instead of centred */ align?: "left" | "right"; at: (size: number) => Layout | null; more?: Placed[] };
/**
 * The glyph sizes `sourceEm` assumes: `default` px for a unit with no measured glyph height, `em` the factor from the glyph's ink height to its em where no halo
 * measurement gives it.
 */
const GLYPH = { default: 24, em: 1.4 };
/** Thinnest (`min`) and thickest (`max`) outline, in em, kept when the halo's em is known; `shaded`: thinnest round a gradient face, whose dark end only the outline parts from a dark ground. Weights, no pass or fail. */
const OUTLINE_EM = { min: 0.15, max: 0.25, shaded: 0.07 };
// Effects are measured in source pixels, then scale with the lettering rather than the reader's zoom. A halo read from the
// mask itself (`style.em`) carries the source glyph size, because the unit's line height is no guide where the halo joins
// a column's glyphs into one run; it is never thinner than 0.15 em, as the pale rim is what keeps dark lettering readable
// over art, nor thicker than 0.25 em.
const sourceEm = (u: Unit) => u.style?.em ?? Math.max(1, (u.glyphH ?? GLYPH.default) * GLYPH.em);
const outlineEm = (u: Unit) => { const o = u.style?.outline; return !o ? 0 : u.style?.em ? clamp(o.width / u.style.em, OUTLINE_EM.min, OUTLINE_EM.max) : Math.max(o.width / sourceEm(u), u.style?.gradient ? OUTLINE_EM.shaded : 0); };
const effectShare = (u: Unit) => Math.max(outlineEm(u), (u.style?.glow?.radius ?? 0) / sourceEm(u), u.stroke && !u.style?.outline ? BG_RING : !isBubble(u.kind) && !u.chat ? TEXT_STROKE : 0);
/** A tall unit whose median interior row (share of the page's width) is under this is narrow: it is set wider than its interior (see `layOut`). THIN. */
const NARROW_W = 0.08;
/**
 * The least gap between two lines of different parts of one balloon, in em of the larger size (the user's "about 0.3 em"): closer, the parts shrink together by
 * `SHRINK` or merge into one block (see `layOut`). A specification, no pass or fail.
 */
const PART_GAP = 0.3;
/**
 * The readable minimum (`layOut`: below it a layout is impossible at readable size; `WHOLE_FROM` and every shrink loop are multiples of it) is at least `px` and
 * `share` of the page's width (14 px at 1280).
 */
const MIN_SIZE = { px: 6, share: 0.011 };
/** The largest English size on a page, a share of its width (102 px at 1280): caps the fill size and the size of tall and shared units. Size, no pass or fail. */
const CEIL = 0.08;
/**
 * The floor that lifts tiny glyph readings (furigana, one-glyph lines) so they do not shrink the text to a speck: the page's median glyph height times `glyph`,
 * kept between `min` and `max` of the page's width. Sizes, no pass or fail.
 */
const FLOOR = { max: 0.055, min: 0.022, glyph: 1.1 };
/**
 * A vertical-CJK room is tall (sized from its interior alone, centred, with the narrow-dialogue rules) when its height is over this times its half-width at the
 * middle (1.3 times its width). THIN.
 */
const TALL = 2.6;
/**
 * A unit lettered much larger than the page's usual (a shout in big type, a title) is sized from its own glyphs: `from` the glyph height over the page's median at
 * which its ceiling starts to grow (the page's times `loud`, the glyph height over `from` times the median). `latin`: a loud unit of a Latin source never grows past
 * this times its glyph height, but keeps the page's ceiling where that is larger. THIN.
 */
const LOUD = { from: 1.2, latin: 1.27 };
/**
 * English size caps from the source lettering: `latin` times the glyph's ink height for a Latin source (the ink is only the capital height, about 0.7 em, set in
 * capitals), `cjk` times it for a CJK source (the ink height is the em), `other` the share of the page's width for a unit with no usable glyph height. Sizes, no
 * pass or fail.
 */
const CAP = { latin: 1.5, cjk: 1.4, other: 0.055 };
/** A bubble text of this many words or more is long dialogue (the block takes `TALL_HEIGHT` of the room and, in a tall or shared bubble, the least air). */
const LONG_WORDS = 6;
/**
 * Air off the outline of tall or shared bubbles, a share of the smaller side: `long` for long dialogue (4%: the 6 px floor decides under 150 px), `short` for the
 * rest (6%), and `shortText` the length in characters up to which a text in a narrow bubble keeps `AIR.narrow` of the widest row instead of the floor.
 */
const TALL_AIR = { long: 0.04, short: 0.06, shortText: 24 };
/** The share of the room's height a long-dialogue or tall unit may take: `limit` at every size but the fill size (20% breathing room), `fill` at the fill size. */
const TALL_HEIGHT = { limit: 0.8, fill: 0.94 };
/**
 * How far a part of a balloon (a lobe, or one utterance of several) may sit off the middle of its usable height, a share of it, to find where its size fits (a
 * pinched corner); a single tall unit uses `REACH`. A size, no pass or fail.
 */
const REACH_SHARED = 0.15;
/**
 * The factor from the source's glyph size read off the OCR text box (`letteringEm`) to the English size it maps to, for a tall or shared CJK unit (`orig`: decides
 * fill against whitespace with `FILL_SMALL`).
 */
const BOX_EM = 1.4;
/**
 * A short text in a roomy bubble stops at this times its source lettering: past that it is a poster, not a fill. Used for the fill size and for the size of a unit
 * that is not filling.
 */
const POSTER = 1.3;
/**
 * The step of the shrink loops, 8% at a time: parts of one balloon that come nearer than `PART_GAP` shrink together (the last step lands on the readable minimum),
 * and a block that overprints an earlier one shrinks (never under the readable minimum).
 */
const SHRINK = 0.92;
/**
 * Most moves or shrinks tried on one block that overprints an earlier one (the 16 tries of 0.3.9 8772888). A count: ±1 change no page of 50, off (none tried) 1+1 (2 parts, size ≤9%). No test, no pair.
 */
const CLASH_TRIES = 16;
/**
 * Where a bubble has no measured interior the outline is only a guess: the overflow of a narrow tall unit stops at the air plus this share of the page's width
 * (with an interior it is `OUTLINE`).
 */
const OUTLINE_GUESS = 0.01;
/**
 * The narrowest lettering of a balloon: below this share of the font's width the upright strokes get too thin relative to the horizontal strokes. THIN.
 */
const SQUEEZE_MIN = 0.72;
/** The share of a balloon's inner height reserved at each end when squeezing: a limit on growth, not a target. THIN. */
const STRETCH_PAD = 0.2;
/** Below this word count, squeezed replies grow no taller than the page's usual lettering (the median of its blocks). THIN. */
const STRETCH_WORDS = 4;
/** Opt-in condensed lettering for tight balloons. */
let stretch = false;
/**
 * The lettering of every unit of a page. A unit is one balloon (see `Unit`): its English is one block in its whole room, or, where
 * the pipeline cut the balloon (a peanut, a pinched or stepped one), one part per lobe, each laid out in its own room (a unit's lines
 * can never meet another's). Of several utterances of a balloon without lobes (`Unit.rooms`) a part per utterance is made, each in its
 * part of the room, and the balloon stays one block only where the parts cannot all reach the readable minimum
 * without their lines coming nearer than `PART_GAP` (see `chosen`; the plans made for that are the ones used). The parts of one balloon share a size
 * (`sharedSizes`). A balloon whose letters would stand taller narrower is squeezed, all its parts alike (`SQUEEZE_MIN`, typeset.ts `squeeze`). The parts come after
 * the units in `own`; `home` is the unit they belong to.
 */
function layOut(units: Unit[], W: number, H: number): Placed[] {
  const min = Math.max(MIN_SIZE.px, W * MIN_SIZE.share), ceil = W * CEIL;
  const narrowed = (m: Metrics, q: number): Metrics => q === 1 ? m : { measure: (w) => q * m.measure(w), space: q * m.space, lh: m.lh };
  const heights = units.flatMap((u) => u.glyphH && /\p{L}/u.test(u.en) ? [u.glyphH] : []).sort((a, b) => a - b);
  const medianGlyph = heights[(heights.length - 1) >> 1] ?? 0;
  const floor = Math.min(W * FLOOR.max, Math.max(W * FLOOR.min, medianGlyph * FLOOR.glyph));
  // Scanlation convention (Blambot's lettering guide: no hyphens in balloons) and the user's judgement (blind pairs, 2026-10-27/28): a word is cut only
  // where no stack of whole words reaches `WHOLE_FROM` times the readable minimum (typeset.ts `largest`).
  const biggest = (at: (size: number) => Layout | null, min: number, max: number) => largest(at, min, max, true);
  // The size rules for one unit lettered as one block in its room; `shared`: one of the parts of a balloon (lobes of a peanut, or an
  // utterance each), `others`: the other units of the page.
  type Plan = { drawn?: true; u: Unit; q: number; region: Region; fit: Layout; base: Region | undefined; reach: number; at: (r: Region, fill?: boolean) => (s: number) => Layout | null; fill: number | undefined; orig: number; stroke: boolean; narrowDialogue: boolean; shared: boolean; /** laid out in its room turned level about this point (`turnedRoom`), and turned back by `place` */ about?: [number, number] };
  // The lines of a list or table (`row`) come from one detected box each column (`rowOf`): they keep the edge their lettering shares, and columns side by side are one table with
  // one size. A weak label (`label`: a stat the detector scored low) joins the column it stands in.
  type Column = { box: Unit["box"]; units: Unit[]; table: Unit[]; align?: "left" | "right"; anchor: number };
  const columns: Column[] = [], columnOf = new Map<Unit, Column>(), ink = (u: Unit) => u.rowBox ?? u.text ?? u.box;
  for (const u of units) if (u.row && u.rowOf) {
    const o = u.rowOf, c = columns.find(({ box: b }) => b.x1 === o.x1 && b.y1 === o.y1 && b.x2 === o.x2 && b.y2 === o.y2);
    if (c) c.units.push(u); else columns.push({ box: o, units: [u], table: [], anchor: 0 });
  }
  for (const u of units) if (u.label) {
    const b = ink(u);
    columns.find(({ box: c }) => Math.min(b.x2, c.x2) - Math.max(b.x1, c.x1) > (b.x2 - b.x1) / 2 && Math.max(c.y1 - b.y2, b.y1 - c.y2) <= 2 * (b.y2 - b.y1))?.units.push(u);
  }
  for (const [n, c] of columns.entries()) {
    const beside = columns.slice(0, n).find(({ box: b }) => 2 * (Math.min(b.y2, c.box.y2) - Math.max(b.y1, c.box.y1)) >= Math.min(b.y2 - b.y1, c.box.y2 - c.box.y1));
    if (beside) c.table = beside.table;
    c.table.push(...c.units);
    const boxes = c.units.map(ink), spread = (v: number[]) => Math.max(...v) - Math.min(...v), mean = (v: number[]) => v.reduce((a, x) => a + x, 0) / v.length;
    const [left, middle, right] = [boxes.map((b) => b.x1), boxes.map((b) => (b.x1 + b.x2) / 2), boxes.map((b) => b.x2)] as const;
    const align = spread(left) <= Math.min(spread(middle), spread(right)) ? "left" : spread(right) < spread(middle) ? "right" : undefined; // not tuned: the edge the lines share best
    Object.assign(c, { align, anchor: mean(align === "left" ? left : align === "right" ? right : middle) });
    for (const u of c.units) columnOf.set(u, c);
  }
  const rowSize = new Map<Unit, number>();
  // Lettering that was turned is laid out in the turned balloon, or in the turned area of free text (the kind says nothing about which: a handwritten aside outside
  // any balloon is often "speech"). One with no readable size there, and the parts of one balloon (lobes, or several utterances, which may lean apart) are lettered level.
  const plan = (u: Unit, shared: boolean, others: Unit[], lettered = true, q = 1): Plan => { // `q`: the glyphs' share of their width
    if (u.tilt && !u.spread) {
      const { x1, y1, x2, y2 } = u.area, step = 4, room = u.interior ?? { y0: y1, step, spans: Array.from({ length: Math.floor((y2 - y1) / step) }, (): [number, number] => [x1, x2]) }; // not tuned: rows of a rectangle
      const r = regionOf(u, W, H), about: [number, number] = [r.cx, r.cy];
      const p = level({ ...u, interior: turnedRoom(room, u.tilt, ...about) }, shared, [], lettered, q, r);
      if (p.fit.size >= min) return { ...p, u, about };
    }
    return level(u, shared, others, lettered, q);
  };
  const level = (u: Unit, shared: boolean, others: Unit[], lettered: boolean, q: number, upright?: Region): Plan => { // `upright`: the room before it was turned, which says what kind of balloon it is; nothing beside a turned one on the page can be compared with it, so it runs past the room only as far as its lettering did. `lettered`: `u.text` is the lettering of one utterance (not the union of a balloon's several), upright like its room
    let text = u.en;
    const m = narrowed(metrics(specOf(u)), q);
    const sourceLines = u.src.split("\n").filter((l) => l.trim());
    const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(u.src);
    let region = regionOf(u, W, H);
    // A tall narrow bubble lettered in vertical CJK: its "glyph height" is a column's width or a fragment, no basis for a size, and the horizontal English takes
    // the whole interior (the official releases fill ~70% of its width). Size it from the interior alone. 2.6: the middle of the gap between the nearest room not
    // tall and the nearest tall one, 5% from either.
    const seen = upright ?? region, tall = cjk && !u.chat && seen.bottom - seen.top > TALL * seen.half(seen.cy - 1, seen.cy + 1);
    // A unit lettered much larger than the page's usual (a shout in big type, a title) is sized from its own glyphs: its ceiling
    // grows with them (`top`), instead of being held to the quiet bubbles' size (a 457 px title of es-121 p1 was held to the page
    // ceiling, 82 px, in a room 950 px wide).
    const loud = !tall && u.glyphH && medianGlyph ? Math.max(1, u.glyphH / medianGlyph / LOUD.from) : 1;
    const top = shared ? ceil : u.glyphH && !cjk && /\p{Script=Latin}/u.test(u.src) ? Math.min(ceil * loud, Math.max(ceil, u.glyphH * LOUD.latin)) : ceil * loud; // a Latin source: a Japanese or Chinese line with an acronym, a name or a trailing 'w' keeps the page ceiling's growth
    // scanlators set English about as tall as the source: a line's ink height (glyphH) is the em for CJK but only the
    // capital height (~0.7 em, set in capitals) for Spanish, so the Latin source gets the larger factor. Tiny readings
    // (furigana, one-glyph lines) get a floor so they don't shrink the text to a speck.
    const cap = tall || shared ? ceil : u.glyphH && /\p{L}/u.test(u.en) ? clamp(u.glyphH * (/\p{Script=Latin}/u.test(u.src) ? CAP.latin : CAP.cjk), floor, top) : W * CAP.other;
    const longDialogue = isBubble(u.kind) && !u.chat && text.split(/\s+/).length >= LONG_WORDS;
    // Short phrases need the same readable stack as long dialogue.
    // A lone exclamation still follows the page size, rather than filling a tall balloon.
    const narrowDialogue = (tall || shared) && text.trim().split(/\s+/).length > 1; // not tuned: one word is not a stack
    // width is all these have: a long text in one gets the least air (4%, the 6 px floor decides), a short one 6%; a short
    // text in a narrow bubble (under ~85 px: its few short lines never get near the outline) keeps 4.5% of the width instead
    // of the floor, as a column's whole width is what it has
    if (tall || shared) region = regionOf(u, W, H, longDialogue ? TALL_AIR.long : TALL_AIR.short, text.length <= TALL_AIR.shortText);
    // A tall bubble under NARROW_W of the page's width (median interior row) is too narrow for English at the size the page
    // is lettered in: its longest word sets the size and the height goes unused. The block may run wider than the interior,
    // by up to a quarter of the interior's width on each side, as far as the outline's outer edge (the air plus `OUTLINE` of the page; 1% where no
    // interior was measured and the outline is only a guess) and never past a neighbouring unit's box (the smaller room of its two sides, so a side with an outline keeps its margin) or the page's edge (a balloon the edge cuts has no outline there: that side alone keeps the air, and the block's centre moves to the free side, `widen`). So is a tall unit with neither a measured interior nor a validated container (free text over art, an
    // oval whose outline was not found): its area is only the source's column, and no outline stands in the way of a wider block.
    const rows = u.interior?.spans.map(([l, r]) => r - l).filter((w) => w > 0).sort((a, b) => a - b);
    const room = rows?.length ? rows[rows.length >> 1]! : 2 * region.half(region.cy - 1, region.cy + 1); // not tuned: 2 x half is the room's width
    // Lettering that stood wider than that room (a shout drawn over the art beside its strip of paper) shows that nothing held it there: the English may run as far past the interior as the lettering did. A part of a balloon (a lobe, an utterance) and the one block of several utterances have no lettering of their own: their text box is the whole balloon's.
    const overhang = lettered && !shared && !u.parts && u.text ? (u.text.x2 - u.text.x1 - room) / 2 : 0;
    if (tall && (overhang > 0 || !upright && ((!u.interior && !u.contained) || room < NARROW_W * W))) {
      const w0 = 2 * region.half(region.cy - 1, region.cy + 1), gap = (dir: number) => others.reduce((g, o) => !(o.box.y1 < region.bottom && o.box.y2 > region.top) ? g : dir > 0 && o.box.x1 >= region.cx ? Math.min(g, o.box.x1 - region.cx - w0 / 2) : dir < 0 && o.box.x2 <= region.cx ? Math.min(g, region.cx - w0 / 2 - o.box.x2) : g, Infinity);
      region = widen(region, overflowBy(w0, region.air ?? 0, (u.interior ? OUTLINE : OUTLINE_GUESS) * W, gap(-1), gap(1), overhang), W);
    }
    if (!u.chat) text = englishBreaks(text); // a last resort: `layoutAt` breaks a word only where no stack of whole words fits
    // `fill`: the block may take 94% of the region's height instead of the usual whitespace (see "Size rule" below)
    const at = (r: Region, fill = false) => (s: number) => {
      const pad = effectShare(u) * s, room = r.bottom - r.top;
      // Limit the available height before breaking lines: rejecting the preferred stack afterward can discard a
      // perfectly fitting, shorter stack at the same size. Tall captions keep the same 20% breathing room as dialogue.
      const limit = q < 1 ? room * (1 - 2 * STRETCH_PAD) : longDialogue || tall ? room * (fill ? TALL_HEIGHT.fill : TALL_HEIGHT.limit) : room;
      const inkRegion: Region = { ...r, top: Math.max(r.top + pad, r.cy - limit / 2), bottom: Math.min(r.bottom - pad, r.cy + limit / 2), half: (a, b) => Math.max(0, r.half(a - pad, b + pad) - pad) };
      return u.chat ? layoutChat(text, m, inkRegion, s) : layoutAt(text, m, inkRegion, s);
    };
    // a row's room runs from the edge its column shares (or to it), as far as the column's box
    const column = columnOf.get(u);
    if (column) {
      const { box: b, align, anchor } = column, half = Math.min(anchor - b.x1, b.x2 - anchor);
      region = align === "left" ? rectRegion(anchor, region.top, b.x2, region.bottom) : align === "right" ? rectRegion(b.x1, region.top, anchor, region.bottom) : rectRegion(anchor - half, region.top, anchor + half, region.bottom);
    }
    let fit = biggest(at(region), min, Math.max(min, cap)), base: Region | undefined, reach = 0;
    // A part of a balloon (a lobe, or one utterance of several) is centred like a long tall dialogue: its cut is slanted, which pulls its centroid off its midline.
    if (shared || tall) {
      // The interior centroid is pulled by tails and occluding art, so the block is placed afresh around the middle of the
      // interior, on its midline at the block's rows (typeset.ts `centred`).
      // A partition can keep a thin sliver of its neighbour below the real lobe. Its full-height midpoint is not the
      // lobe's visual centre; allow the block to find the roomy part without crossing its disjoint row boundary.
      reach = shared ? REACH_SHARED : REACH;
      const c = centred(region, (q) => biggest(at(q), min, Math.max(min, cap)), reach);
      if (c) { if (shared) base = region; region = c.region; fit = c.fit; } // `base`: the block is centred again at its final size, see `place` below
    }
    // Expansion is safe only inside the erased rectangle, never onto unexamined art or another unit.
    if (!fit && isBubble(u.kind) && !u.interior && u.patch && !u.stroke) {
      const b = u.box;
      if (!others.some((o) => o.box.x1 < b.x2 && o.box.x2 > b.x1 && o.box.y1 < b.y2 && o.box.y2 > b.y1)) {
        const q = rectRegion(b.x1, b.y1, b.x2, b.y2), f = biggest(at(q), min, Math.max(min, cap));
        if (f) { region = q; fit = f; }
      }
    }
    const drawn = !fit && u.row;
    if (!fit) {
      const tinyAt = (q: Region) => largest(at(q), 0.1, min); // not tuned: any positive size under the minimum will do. Impossible at readable size: keep all text inside the region, the largest layout that fits (a cut where it is bigger: no whole-word layout is readable either)
      // a tall or shared unit is centred in the room it has even then (`centred` above found no readable fit, so the block stayed on the interior's centroid, off its midline)
      const c = shared || tall ? centred(region, tinyAt, reach) : null, tiny = c ? c.fit : tinyAt(region);
      if (c) region = c.region;
      if (!tiny && u.chat) return plan({ ...u, chat: false }, shared, others, lettered, q); // rows that no band of the balloon holds (rows are only a list's or a chat's look): lettered as prose
      fit = tiny!;
    }
    // Size rule (typeset.ts `fillSize`): a unit fills its bubble by default, at 95% of the largest size that fits the whole region (edge
    // margins as laid out). Only lettering that is clearly small for its bubble keeps the whitespace it had: the unit's own size above.
    // The source's size: the lettering's own glyph height, or for vertical lettering (no usable glyph height) the OCR text box
    // (typeset.ts `letteringEm`).
    const orig = tall || shared ? (u.text && cjk ? clamp(letteringEm(u.text, sourceLines) * BOX_EM, min, ceil) : 0) : cap;
    // A short text in a roomy bubble stops at 1.3 times the source lettering: past that it is a poster, not a fill (the ceiling alone allowed 82 px)
    const full = u.chat ? fit.size : Math.max(biggest(at(region, true), min, Math.max(min, top))?.size ?? 0, fit.size);
    const filled = u.chat ? undefined : fillSize(full, orig);
    // the 5% under the layout's limit never takes a unit that reads at the minimum below it (whole words win down to the minimum, so a
    // unit just above it must not end just under it)
    const fill = filled && Math.min(Math.max(filled, Math.min(min, full)), Math.max(POSTER * orig, fit.size));
    return { u, q, region, fit, base, reach, at, fill, orig, stroke: !!u.stroke, narrowDialogue, shared, ...(drawn && { drawn }) };
  };
  // the size a plan takes before the parts of its balloon are compared: a unit that is not filling is kept to 1.3 times its source's size
  const ownSize = (o: Item) => Math.min(o.most ?? Infinity, o.fill ?? (o.narrowDialogue || o.shared ? o.fit.size : Math.min(o.fit.size, POSTER * (o.orig || Infinity))));
  type Item = Plan & { scale?: number; /** a squeezed short line's ceiling (`STRETCH_WORDS`) */ most?: number };
  const known = new Map<Unit, Item>(), planned = new Map<object, Item>(), group = new Map<number, number[]>();
  const place = (its: Item[], i: number, together?: number[]): Placed => {
    const { u, q, region: found, base, reach, fit, at: atIn, stroke, narrowDialogue, about, drawn } = its[i]!;
    const row = rowSize.get(u), info = columnOf.get(u);
    if (u.row && drawn) return { u, q, lay: fit, cx: found.cx, cy: found.cy, bottom: found.bottom, stroke, tilt: 0, at: atIn(found), drawn };
    if (row !== undefined && info) {
      const lay = atIn(found)(row);
      if (!lay) return { u, q, lay: fit, cx: found.cx, cy: found.cy, bottom: found.bottom, stroke, tilt: 0, at: atIn(found), drawn: true };
      const { align } = info, cx = align === "left" ? info.anchor + lay.w / 2 : align === "right" ? info.anchor - lay.w / 2 : info.anchor;
      return { u, q, lay, cx, cy: found.cy, bottom: found.bottom, stroke, tilt: 0, at: atIn(found), ...(align && { align }) };
    }
    // The parts of a balloon share a size (typeset.ts `sharedSizes`).
    const members = together ?? (u.spread ? group.get(i) ?? [i] : [i]); // the parts of one balloon (`together`: those `chosen` is still lettering) and one utterance spread over lobes share a size
    const single = !u.chat && !isBubble(u.kind) && !u.contained && !u.label && !!u.text && u.src.split("\n").filter((l) => l.trim()).length === 1; // its English is no taller than the line was
    const size = Math.min(single ? u.text!.y2 - u.text!.y1 : Infinity, (its[i]!.scale ?? 1) * sharedSizes(members.map((j) => ownSize(its[j]!)))[members.indexOf(i)]!);
    // A lobe of a shared balloon may sit up to 15% of its height off the middle, wherever its largest size fits (a pinched
    // corner). The lobes share a size, usually below that one, and at it the middle often fits in whole words: centre the
    // block again for that size where it does.
    const whole = (q: Region) => { const l = atIn(q)(size); return l && !l.cut ? l : null; };
    const middle = base && size < fit.size ? centred(base, whole, reach) : null, region = middle?.region ?? found;
    const at = atIn(region, size > fit.size);
    // Readability wins over prettier, smaller stacks in narrow dialogue; the interior still bounds every line.
    const lay = u.chat ? fit : narrowDialogue ? at(size) ?? fit : settle(at, size) ?? fit;
    const tilt = about ? u.tilt! : 0, [cx, cy] = about ? turn(region.cx, region.cy, tilt, ...about) : [u.chat ? region.cx - lay.edge! : region.cx, region.cy];
    return { u, q, lay, cx, cy, bottom: region.bottom, stroke, tilt, at, ...(drawn && { drawn }) };
  };
  // each line of a block as a rectangle, outline and glow included (lines are centred; a layout without line widths, a chat's, is one rectangle)
  const lines = (p: Placed) => p.lay.lines.map((_, k) => {
    const pad = effectShare(p.u) * p.lay.size, lh = p.lay.h / p.lay.lines.length, w = p.lay.ws?.[k] ?? p.lay.w, y = p.cy - p.lay.h / 2 + k * lh;
    const x = p.align === "left" ? p.cx - p.lay.w / 2 : p.align === "right" ? p.cx + p.lay.w / 2 - w : p.cx - w / 2;
    return [x - pad, y - pad, x + w + pad, y + lh + pad] as const;
  });
  const rect = (p: Placed) => {
    const pad = effectShare(p.u) * p.lay.size, x = p.u.chat ? p.cx : p.cx - p.lay.w / 2;
    if (p.tilt) { // the upright rectangle around the turned one
      const c = Math.abs(Math.cos(p.tilt)), s = Math.abs(Math.sin(p.tilt)), w = (p.lay.w * c + p.lay.h * s) / 2 + pad, h = (p.lay.w * s + p.lay.h * c) / 2 + pad;
      return [p.cx - w, p.cy - h, p.cx + w, p.cy + h] as const;
    }
    return [x - pad, p.cy - p.lay.h / 2 - pad, x + p.lay.w + pad, p.cy + p.lay.h / 2 + pad] as const;
  };
  // the parts of one balloon, every one readable and `PART_GAP` from the others
  const clear = (laid: Placed[]) => {
    const boxes = laid.map(lines);
    return laid.every((q) => q.lay.size >= min) && laid.every((q, i) => laid.every((r, j) => j <= i || boxes[i]!.every((a) => boxes[j]!.every((b) => Math.hypot(Math.max(0, a[0] - b[2], b[0] - a[2]), Math.max(0, a[1] - b[3], b[1] - a[3])) >= PART_GAP * Math.max(q.lay.size, r.lay.size)))));
  };
  // Several utterances in one balloon (`Unit.rooms`): one part each (the user's choice, "parts, unless they clash"), each in the room the pipeline flooded
  // from its own lettering (cut apart from its siblings' where they overlap), lettered like a lobe of a peanut (`plan` with `shared`: the size of its own
  // source, `Unit.rooms[].src`), all at one size (`sharedSizes`). Parts whose lines come nearer than `PART_GAP` shrink together; one merged block where
  // a part would fall under the readable minimum doing so.
  const chosen = units.map((u): Unit => {
    if (!u.rooms) return u;
    const { rooms, ...block } = u, rest = units.filter((o) => o !== u);
    const parts = rooms.map((p) => plan({ ...block, en: p.en, interior: p.room, text: p.box, src: p.src, kind: p.kind ?? block.kind, emphasis: p.emphasis, voice: p.voice, spread: true }, true, rest)), all = parts.map((_, j) => j);
    const letter = (scale: number) => { const its = parts.map((p): Item => ({ ...p, scale })); return { its, laid: its.map((_, k) => place(its, k, all)) }; };
    // Parts that come nearer than `PART_GAP` shrink together, 8% at a time as overprinting blocks do (see below), the last step landing on the readable minimum.
    let best = letter(1), scale = 1, ok = clear(best.laid);
    while (!ok) {
      const floor = min / (Math.min(...best.laid.map((q) => q.lay.size)) / scale); // the scale at which the smallest part is at the readable minimum
      if (scale <= floor) break;
      best = letter((scale = Math.max(scale * SHRINK, floor)));
      ok = clear(best.laid);
    }
    // The balloon is one block only where its parts cannot clear each other at the readable minimum.
    if (ok) {
      const list = rooms.map((p) => ({ en: p.en, room: p.room, kind: p.kind, emphasis: p.emphasis, voice: p.voice }));
      list.forEach((p, k) => planned.set(p, best.its[k]!));
      return { ...block, parts: list, spread: true };
    }
    known.set(block, plan(block, false, rest, false));
    return block;
  });
  const own = chosen.slice(), count = chosen.length, home: number[] = [];
  chosen.forEach((u, i) => {
    if (!u.parts) return;
    const members = [i];
    u.parts.forEach((p, k) => {
      const part: Unit = { ...u, en: p.en, interior: p.room, kind: p.kind ?? u.kind, emphasis: p.emphasis, voice: p.voice };
      if (planned.has(p)) known.set(part, planned.get(p)!);
      if (k) { members.push(own.length); home.push(i); own.push(part); } else own[i] = part;
    });
    for (const j of members) group.set(j, members);
  });
  const items: Item[] = own.map((u, i) => known.get(u) ?? plan(u, !!u.spread && group.has(i), own.filter((_, j) => j !== i)));
  for (const table of new Set(columns.map((c) => c.table))) {
    const fits = table.map((u) => items[own.indexOf(u)]!).map((it) => (it.drawn ? 0 : it.fit.size)), size = Math.max(min, Math.min(...fits));
    for (const u of table) rowSize.set(u, size);
  }
  // Rows of one list or table share the largest size that fits every readable row of it; a row that cannot fit at that size stays as drawn.
  // Balloons whose letters stand taller narrower are squeezed, the parts of one alike. Only measured balloons: free lettering has no inner height to fill, rows are
  // left-aligned.
  const sizes = stretch ? items.map(ownSize).sort((a, b) => a - b) : [];
  const usual = sizes[(sizes.length - 1) >> 1] ?? 0;
  if (stretch) chosen.forEach((u, i) => {
    if (!u.interior || !isBubble(u.kind) || u.chat) return;
    const members = group.get(i) ?? [i], flat = members.map((j) => items[j]!), most = u.en.trim().split(/\s+/).length < STRETCH_WORDS ? usual : Infinity;
    const { q, value } = squeeze((width) => width === 1 ? flat : members.map((j, k): Item => {
      const v = own[j]!, original = flat[k]!;
      return { ...plan(v, original.shared, own.filter((_, o) => o !== j), !known.has(v), width), scale: original.scale, most };
    }), (its) => Math.min(most, tightest(its.map(ownSize))), SQUEEZE_MIN);
    if (q === 1) return;
    // Taller parts must still clear each other where the parts at full width did.
    if (members.length > 1) {
      const all = members.map((_, j) => j);
      if (!clear(all.map((k) => place(value, k, all))) && clear(all.map((k) => place(flat, k, all)))) return;
    }
    members.forEach((j, k) => { items[j] = value[k]!; });
  });
  const placed = items.map((_, i) => place(items, i));
  // cramped pages: a block never overprints an earlier one. Free text on an open surface (prose, narration) slides down
  // past it while it stays in its area, the way English runs longer than the Japanese it replaces; otherwise the later
  // block shrinks.
  const clash = (a: Placed, b: Placed) => { const r = rect(a), s = rect(b); return r[0] < s[2] && s[0] < r[2] && r[1] < s[3] && s[1] < r[3]; };
  for (let i = 0; i < placed.length; i++) {
    const p = placed[i]!;
    for (let n = 0, other: Placed | undefined; n < CLASH_TRIES && !p.u.chat && !p.u.row && (other = placed.slice(0, i).find((o, j) => !group.get(i)?.includes(j) && clash(p, o))); n++) { // parts of one balloon are disjoint; rows keep the list's shared size
      const dy = rect(other!)[3] - rect(p)[1];
      if (!isBubble(p.u.kind) && !p.tilt && p.cy + dy + p.lay.h / 2 <= p.bottom) p.cy += dy; // not tuned: half the block's height
      else { // 8% smaller, never under the readable minimum (which itself is tried before stopping)
        // Of two free blocks the larger one gives way: two lines of one sign keep a like size, where the later one alone would end tiny beside the first.
        const big = !isBubble(p.u.kind) && !isBubble(other!.u.kind) && !other!.u.row && !other!.u.chat && other!.lay.size > p.lay.size ? other! : p;
        const to = Math.max(min, big.lay.size * SHRINK), smaller = to < big.lay.size ? big.at(to) : null;
        if (!smaller) break;
        big.lay = smaller;
      }
    }
  }
  for (const [k, h] of home.entries()) (placed[h]!.more ??= []).push(placed[count + k]!);
  return placed.slice(0, count);
}

// The outline of text over art: a ring of hard (unblurred) shadows. -webkit-text-stroke with paint-order ate into the
// glyphs in Firefox; shadows leave the fill untouched and look the same everywhere. A thick ring (from 0.08 em) has 24
// directions plus a second ring at half the radius: the offset copies of thin strokes would otherwise leave scallops.
// `q`: the lettering's squeeze, which the ring's sideways offsets are widened by so it stays as thick on the sides.
const ring = (color: string, width: number, q: number) => {
  const round = (r: number, n: number) => Array.from({ length: n }, (_, i) => `${((r * Math.cos((2 * Math.PI * i) / n)) / q).toFixed(4)}em ${(r * Math.sin((2 * Math.PI * i) / n)).toFixed(4)}em ${color}`);
  return (width < 0.08 ? round(width, 16) : [...round(width, 24), ...round(width / 2, 12)]).join(","); // not tuned: sizes of a rendering (a ring thicker than 0.08 em has 24 directions plus a half-radius ring: thin ones would scallop)
};
// per image overlay: `units` are all of the image's units in page order and `placed` their lettering, laid out together (so a
// first view matches a cache replay); `erase`: each unit's decoded erase patch once known (null: it has none, the original stays);
// `patched`: the patches in the layer. A unit appears with its erase, never before.
type Layer = { img: PageEl; /** the neighbours the page was read with */ near: Near; /** sides the page can join: a neighbour that shows up later or changes has the page read again (`joinLate`); `tried`: the last neighbour source asked for a side, so a failed ask is not repeated until it changes */ open: Side[]; tried: Partial<Record<Side, string>>; /** the sides whose neighbour is still to come: a balloon cut there waits for it (`waitsAt`); `seen`: when such an edge was first on screen */ waits: Side[]; seen: Partial<Record<Side, number>>; /** since when a joined image is another one in its place (`joinLate`) */ redrawn?: number; units: Unit[]; W: number; H: number; placed: Placed[]; erase: Map<number, string | null>; patched: Map<number, HTMLDivElement>; mirrors: Partial<Record<Side, HTMLDivElement>> };
const layerUnits = new WeakMap<HTMLDivElement, Layer>();

// --- a strip sliced into images: the image right above or below is read with this one (background.ts), and a balloon on the join is lettered by one of the two
const SIDES: Side[] = ["above", "below"];
/** `src`: URL, or a pixel page's `px:` id; `rows`: a canvas neighbour's edge rows as a PNG data URL (never the whole strip). */
type Neighbour = { el: PageEl; src: string; rows?: string };
type Near = Partial<Record<Side, Neighbour>>;
const rowCrops = new WeakMap<HTMLCanvasElement, Partial<Record<Side, { src: string; rows: string }>>>();
/** The edge rows of a canvas neighbour that can meet a join, cropped to `JOIN_MARGIN` widths (a blank/tainted canvas has none). The crop belongs to the pixel version `src`: the 400 ms cache can return an old id after a repaint, so the canvas is checked against the hashed pixels before cropping or reusing live edge rows. */
function canvasRows(el: HTMLCanvasElement, side: Side): string | undefined {
  let src = srcOf(el);
  if (!/^px:/.test(src)) return;
  const entry = seen.get(el);
  if (!entry?.id || entry.id !== src || entry.sig !== sigOf(el)) {
    src = pixelSrc(el, true);
    if (!/^px:/.test(src)) return;
  }
  const known = rowCrops.get(el)?.[side];
  if (known?.src === src) return known.rows;
  const rows = joinRows(el.width, el.height);
  if (!rows) return;
  try {
    const cv = document.createElement("canvas");
    cv.width = el.width; cv.height = rows;
    const cx = cv.getContext("2d");
    if (!cx) return;
    cx.drawImage(el, 0, side === "above" ? el.height - rows : 0, el.width, rows, 0, 0, el.width, rows);
    const data = cv.toDataURL("image/png");
    if (!data.startsWith("data:image/png;base64,")) return;
    rowCrops.set(el, { ...rowCrops.get(el), [side]: { src, rows: data } });
    return data;
  } catch { return; }
}
/**
 * Two images are slices of one strip, one directly above the other, when their shown widths and left edges differ by at most `skew` css px and the lower starts at
 * most `gap` px under the upper ends, or `over` px above that (fractional layout). Spaced pages, a side-by-side spread and a page laid over another are none.
 */
const TOUCH = { skew: 1, gap: 2, over: 1 };
/** Whether the image at `q` is drawn directly `side` of the one at `r` (`TOUCH`). One without a size (not loaded) is not told. */
function touches(r: DOMRect, q: DOMRect, side: Side) {
  const gap = side === "below" ? q.top - r.bottom : r.top - q.bottom;
  return r.height > TOUCH.over && q.height > TOUCH.over && gap >= -TOUCH.over && gap <= TOUCH.gap && Math.abs(q.width - r.width) <= TOUCH.skew && Math.abs(q.left - r.left) <= TOUCH.skew;
}
function neighbour(img: PageEl, side: Side): Neighbour | undefined {
  const r = img.getBoundingClientRect();
  for (const { el, box } of pagesOnPage()) {
    if (el === img || !touches(r, box, side)) continue;
    const src = srcOf(el);
    if (/^https?:/.test(src)) return { el, src };
    if (isCanvas(el) && /^px:/.test(src)) {
      const rows = canvasRows(el, side);
      if (rows) return { el, src, rows };
    }
  }
}
/** How long (ms) a balloon cut by the page's edge waits, once that edge is on screen, for a page that is not there yet (`waitsAt`), and a join for one being drawn again. A guess: a bound for boxes that never become one. */
const WAIT_PAGE = 10_000;
/** An image that has its picture: one `neighbour` cannot use is no page still to come. */
const shows = (q: Element) => [q, ...q.querySelectorAll("img")].some((i) => i.localName === "img" && (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth >= PAGE_W);
/** Whether a page is there, or still to come, directly `side` of `img`: an empty box of a page's shape is what a reader keeps for one it has not drawn yet. */
function awaited(img: PageEl, side: Side): boolean {
  if (neighbour(img, side)) return true;
  const r = img.getBoundingClientRect(), next = (el: Element) => (side === "below" ? el.nextElementSibling : el.previousElementSibling);
  for (let el: Element | null = img; el && el !== document.body; el = el.parentElement) { // the box beside it, or beside a wrapper that ends with it
    const w = el.getBoundingClientRect();
    if (Math.abs(side === "below" ? w.bottom - r.bottom : w.top - r.top) > TOUCH.gap) return false;
    let q = next(el);
    while (q?.classList.contains("tl-layer")) q = next(q);
    if (!q) continue;
    const box = q.getBoundingClientRect();
    return touches(r, box, side) && box.height >= PAGE_MIN_ASPECT * box.width && !q.textContent?.trim() && !shows(q);
  }
  return false;
}
/** The sides where a balloon cut by the page's edge waits for the neighbour (`Layer.waits`): one is awaited, the page was read without it, and reading it again with it has not failed, nor has it kept the reader waiting. */
const waitsAt = (s: Pick<Layer, "img" | "near" | "open" | "tried" | "seen">): Side[] => s.open.filter((side) => !s.near[side] && (working.has(s.img) || (!s.tried[side] && !(performance.now() - (s.seen[side] ?? Infinity) > WAIT_PAGE))) && awaited(s.img, side));
/** Half of a balloon in English over the other half's original reads worse than the original alone. */
const waiting = (s: Layer, i: number) => s.waits.some((side) => (side === "above" ? s.units[i]!.box.y1 <= JOIN_EDGE * s.W : s.units[i]!.box.y2 >= s.H - JOIN_EDGE * s.W));
/** An image off screen waits while its own file, or that of the image before or after it, is still loading: the reader is elsewhere, and its neighbours are known once those have a size. */
function loading(img: PageEl) {
  if (!isImg(img)) return false;
  const all = document.images, i = Array.prototype.indexOf.call(all, img) as number, r = img.getBoundingClientRect();
  if (onScreen(r)) return false;
  let waits = false;
  for (const o of [img, all[i - 1], all[i + 1]]) {
    if (!o || o.complete || !o.getAttribute("src")) continue;
    const q = o.getBoundingClientRect();
    if (o !== img && Math.abs(q.top - r.bottom) > TOUCH.gap && Math.abs(r.top - q.bottom) > TOUCH.gap) continue; // not stacked on it
    o.loading = "eager";
    waits = true;
  }
  return waits;
}
/** Whether the page `above` letters unit `i` of the page `s` below it too, over the join: each box holds the other's middle. */
function holds(above: Layer, s: Layer, i: number) {
  const k = above.W / s.W, { x1, y1, x2, y2 } = s.units[i]!.box, b = { x1: x1 * k, y1: y1 * k + above.H, x2: x2 * k, y2: y2 * k + above.H };
  const inside = (a: Unit["box"], o: Unit["box"]) => { const x = (o.x1 + o.x2) / 2, y = (o.y1 + o.y2) / 2; return a.x1 <= x && x <= a.x2 && a.y1 <= y && y <= a.y2; };
  return [...above.patched.keys()].some((j) => { const a = above.units[j]!.box; return a.y2 > above.H && inside(a, b) && inside(b, a); });
}
function unmirror(s: Layer) {
  for (const side of SIDES) s.mirrors[side]?.remove();
  s.mirrors = {};
}
/**
 * A balloon on a join reaches into the neighbour. A layer is clipped to its own image, so a copy of it, cut down to the neighbour's side of the join, goes beside
 * the neighbour: in its stacking context and inside whatever clips it, above its own layer. A changed layer drops its copies (`unmirror`), and this remakes them.
 * A balloon both pages hold is lettered on both sides by the upper one: their layouts differ by a few px, a step through the letters at the join.
 */
function mirror(layer: HTMLDivElement) {
  const s = layerUnits.get(layer)!, { img, H, near } = s;
  for (const side of SIDES) {
    let n = near[side];
    if (!n) continue;
    const crossing = [...s.patched.keys()].filter((i) => {
      const u = s.units[i]!, rows = u.interior;
      return side === "above" ? Math.min(u.box.y1, u.area.y1, rows?.y0 ?? 0) < 0 : Math.max(u.box.y2, u.area.y2, rows ? rows.y0 + rows.step * rows.spans.length : 0) > H;
    });
    let there = crossing.length > 0 && n.el.isConnected && touches(img.getBoundingClientRect(), n.el.getBoundingClientRect(), side);
    if (crossing.length && !there) { // a reader may drop and re-add the elements around the screen: the same image is looked for again
      const found = neighbour(img, side);
      if (found?.src === n.src) { n = near[side] = found; there = true; s.mirrors[side]?.remove(); } // its copy stands beside the element that went
    }
    // the page above letters it only while it stands there: one the reader hid, or a replacement not lettered yet, does not
    const above = side === "above" && layerUnits.get(layers.get(n.el)!), owned = above && above.near.below?.src === srcOf(img) && crossing.every((i) => holds(above, s, i));
    let copy = s.mirrors[side];
    if (!there || owned || srcOf(n.el) !== n.src) { copy?.remove(); delete s.mirrors[side]; continue; }
    const el = n.el;
    if (!copy?.isConnected) (layers.get(el) ?? el).after(copy = s.mirrors[side] = layer.cloneNode(true) as HTMLDivElement);
    // the copy stands where this image would if it met the neighbour exactly; only what reaches past it, over the neighbour, shows
    Object.assign(copy.style, {
      left: `${el.offsetLeft}px`, top: `${side === "below" ? el.offsetTop - img.offsetHeight : el.offsetTop + el.offsetHeight}px`, overflow: "visible",
      clipPath: side === "below" ? `inset(100% 0 ${-el.offsetHeight}px 0)` : `inset(${-el.offsetHeight}px 0 100% 0)`,
    });
  }
}
function textEl({ u, q, lay, cx, cy, stroke, tilt, align }: Placed, W: number, H: number) {
  const el = document.createElement("div");
  el.className = `tl-text${u.chat ? " tl-chat" : ""}`;
  styleFont(el, specOf(u));
  el.textContent = lay.lines.join("\n");
  if (u.style?.gradient) { // a second copy of the letters over the plain ones (`::after`), so the outline and glow stay under the fill
    el.dataset.g = el.textContent;
    el.style.setProperty("--g", `linear-gradient(rgb(${u.style.gradient.from}),rgb(${u.style.gradient.to}))`);
    if (u.style.gradient.line) el.style.setProperty("--gs", "100% calc(var(--lh)*1em)");
  }
  el.style.left = pct(cx, W);
  el.style.top = pct(cy, H);
  if (align) el.style.textAlign = align;
  el.style.setProperty("--s", String(lay.size));
  if (tilt || q < 1) el.style.transform = `translate(-50%,-50%)${tilt ? ` rotate(${tilt.toFixed(3)}rad)` : ""}${q < 1 ? ` scaleX(${q.toFixed(2)})` : ""}`;
  // inline !important: dark-mode extensions (Dark Reader) override inline colours with their own !important rules
  el.style.setProperty("color", `rgb(${u.fg})`, "important");
  // ...and pin the glyph fill to it: Dark Reader's own rule for an inline `color: rgb(0, 0, 0) !important` sets -webkit-text-fill-color to its light text colour, which left black lettering hollow inside its dark stroke.
  el.style.setProperty("-webkit-text-fill-color", "currentcolor", "important");
  // Foreground thickening can swallow a thin measured outline, especially a pale rim around coloured lettering.
  if (u.style?.outline) el.style.setProperty("-webkit-text-stroke", "0", "important");
  const shadows: string[] = [];
  if (u.style?.outline) shadows.push(ring(`rgb(${u.style.outline.color})`, outlineEm(u), q));
  else if (stroke && !u.style?.glow) shadows.push(ring(`rgb(${ringColour(u.bg, u.fg)})`, BG_RING, q));
  if (u.style?.glow) {
    const g = u.style.glow, radius = g.radius / sourceEm(u);
    // The measured glow is a profile from the lettering's edge (a plateau of `strength`, then a gaussian tail of radius 2σ). A blur of the lettering itself keeps only about a third of the strength at the edge of thin strokes, so the glow is drawn
    // as the lettering shifted outward by half the radius in 12 directions (a grown copy), each blurred by half the radius at half the strength, under the plain blur: edge opacity near `strength`, the tail unchanged. Sizes of a rendering, no pass/fail.
    const grown = radius * 0.5; // not tuned: sizes of a rendering, the grown copy is half the glow's radius, 12 directions
    for (let i = 0; i < 12; i++) shadows.push(`${((grown * Math.cos((2 * Math.PI * i) / 12)) / q).toFixed(4)}em ${(grown * Math.sin((2 * Math.PI * i) / 12)).toFixed(4)}em ${grown}em rgba(${g.color},${g.strength / 2})`);
    shadows.push(`0 0 ${radius}em rgba(${g.color},${g.strength})`);
  }
  if (shadows.length) el.style.setProperty("text-shadow", shadows.join(","), "important");
  return el;
}
/** `a` without `b`. */
function cutOut(a: Unit["box"], b: Unit["box"]): Unit["box"][] {
  const x1 = Math.max(a.x1, b.x1), y1 = Math.max(a.y1, b.y1), x2 = Math.min(a.x2, b.x2), y2 = Math.min(a.y2, b.y2);
  if (x1 >= x2 || y1 >= y2) return [a];
  const out: Unit["box"][] = [];
  if (a.y1 < y1) out.push({ ...a, y2: y1 });
  if (a.y2 > y2) out.push({ ...a, y1: y2 });
  if (a.x1 < x1) out.push({ x1: a.x1, y1, x2: x1, y2 });
  if (a.x2 > x2) out.push({ x1: x2, y1, x2: a.x2, y2 });
  return out;
}
/** Cuts `patch` around the boxes of rows kept as drawn: a neighbouring crop cut from the erased page carries their masks too. */
function clipPatch(patch: HTMLDivElement, box: Unit["box"], drawn: Unit["box"][]) {
  const holes: Unit["box"][] = [];
  for (const b of drawn) {
    let rest = [{ x1: Math.max(box.x1, b.x1), y1: Math.max(box.y1, b.y1), x2: Math.min(box.x2, b.x2), y2: Math.min(box.y2, b.y2) }];
    if (rest[0]!.x1 >= rest[0]!.x2 || rest[0]!.y1 >= rest[0]!.y2) continue;
    for (const h of holes) rest = rest.flatMap((r) => cutOut(r, h));
    holes.push(...rest);
  }
  if (!holes.length) { patch.style.clipPath = ""; return; }
  const x = (v: number) => pct(v - box.x1, box.x2 - box.x1), y = (v: number) => pct(v - box.y1, box.y2 - box.y1);
  const pts = ["0% 0%", "100% 0%", "100% 100%", "0% 100%", "0% 0%"];
  for (const h of holes) { // out and back along the same bridge: even-odd cancels the bridge and keeps the hole
    const ring = [`${x(h.x1)} ${y(h.y1)}`, `${x(h.x2)} ${y(h.y1)}`, `${x(h.x2)} ${y(h.y2)}`, `${x(h.x1)} ${y(h.y2)}`];
    pts.push(...ring, ring[0]!, "0% 0%");
  }
  patch.style.clipPath = `polygon(evenodd, ${pts.join(", ")})`;
}
/** Puts up what `s.erase` now lets show of `units`: the erase patches (below all text, lettering of earlier batches included) and then the lettering. */
function reveal(layer: HTMLDivElement, s: Layer, units: Iterable<number>) {
  if (layers.get(s.img) !== layer) return; // taken down while its erase was on the way: a copy made now would never go (`mirror`)
  const asDrawn = (i: number) => s.placed[i]!.drawn || waiting(s, i);
  for (const [i, patch] of s.patched) if (asDrawn(i)) { patch.remove(); s.patched.delete(i); } // a row the layout cannot letter shows its original
  const erased = [...units].filter((i) => s.erase.get(i) && !asDrawn(i)), firstText = layer.querySelector(".tl-text");
  const fresh = erased.filter((i) => !s.patched.has(i));
  for (const i of fresh) {
    const { x1, y1, x2, y2 } = s.units[i]!.box, patch = document.createElement("div");
    patch.className = "tl-patch";
    Object.assign(patch.style, { left: pct(x1, s.W), top: pct(y1, s.H), width: pct(x2 - x1, s.W), height: pct(y2 - y1, s.H), backgroundImage: `url("${s.erase.get(i)}")` });
    s.patched.set(i, patch);
  }
  // Chrome holds a background image to the site's own policy (many allow no data: images), unless this script is what makes it work out the element's style. So that
  // happens here, once, where the element is surely displayed: the layer may be hidden now, by us or by the reader. The element keeps its loaded image when it moves.
  if (fresh.length) { document.documentElement.append(...fresh.map((i) => s.patched.get(i)!)); void document.documentElement.offsetHeight; }
  for (const i of fresh) layer.insertBefore(s.patched.get(i)!, firstText);
  for (const i of erased) for (const p of [s.placed[i]!, ...(s.placed[i]!.more ?? [])]) layer.append(textEl(p, s.W, s.H));
  const drawn = s.units.flatMap((u, i) => (asDrawn(i) ? [u.box] : []));
  for (const [i, patch] of s.patched) clipPatch(patch, s.units[i]!.box, drawn);
  unmirror(s);
  mirror(layer);
}
/** Letter every unit afresh (a font change): the page's sizing is chosen again from all of them. */
function lettering(layer: HTMLDivElement) {
  const s = layerUnits.get(layer)!;
  layer.querySelectorAll(".tl-text").forEach((e) => e.remove());
  s.placed = layOut(s.units, s.W, s.H);
  reveal(layer, s, s.placed.keys());
}
/** The next part of a tall strip: its units join the layer's (in page order), and the page is lettered afresh from all of them, as for a font change. Units already up keep their erase and are not taken down. */
function addUnits(layer: HTMLDivElement, more: Unit[]) {
  const s = layerUnits.get(layer)!;
  s.units = [...s.units, ...more];
  s.waits = waitsAt(s); // the last part tells about the page's lower edge
  lettering(layer);
}
// Layers are absolute siblings of their images, so an image that moves inside its offset parent (an image or ad loaded above
// it, a header collapsed) leaves its layer behind. Every layer is checked against its image on each document or image resize
// and each tick: all reads before any write, and unmoved layers are not written, so many layers cost one layout.
// ponytail: a shift that changes neither the document's height nor an image's size waits for the 1 s tick.
const spot = new WeakMap<HTMLDivElement, string>();
function place() {
  const moved: [PageEl, HTMLDivElement, [x: number, y: number, w: number, h: number]][] = [];
  for (const [img, layer] of layers) {
    const at: [number, number, number, number] = [img.offsetLeft, img.offsetTop, img.offsetWidth, img.offsetHeight];
    if (spot.get(layer) !== at.join()) moved.push([img, layer, at]);
  }
  for (const [img, layer, [x, y, w, h]] of moved) {
    spot.set(layer, `${x},${y},${w},${h}`);
    Object.assign(layer.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` });
    layer.style.setProperty("--u", `${w / widthOf(img)}px`); // layout is in image pixels: resizing only rescales
    unmirror(layerUnits.get(layer)!); // copies of the old size
  }
  for (const layer of layers.values()) if (layer.isConnected) mirror(layer); // Chrome leaves the script of a replaced version running: its layers are gone from the page
}
const resized = new ResizeObserver(place);

/** The overlay of an image with all its units laid out together and none shown yet (see `show`). */
function newLayer(img: PageEl, units: Unit[], near: Near = {}, open: Side[] = []): HTMLDivElement {
  const old = layers.get(img);
  if (old) { unmirror(layerUnits.get(old)!); old.remove(); }
  const layer = document.createElement("div"), W = widthOf(img), H = heightOf(img);
  layer.className = `tl-layer${auto && !paused && !original ? "" : " tl-hidden"}`;
  // The lettering is DOM text in the page: a browser translating the page from the comic's language rewrote the English word by word after it was laid out
  // ("Let's hurry once we get there." became "LET'S AND HURRY GET THERE."). translate="no" keeps page translators off it.
  layer.translate = false;
  layer.lang = "en";
  layerUnits.set(layer, { img, near, open, tried: {}, seen: {}, waits: waitsAt({ img, near, open, tried: {}, seen: {} }), units, W, H, placed: layOut(units, W, H), erase: new Map(), patched: new Map(), mirrors: {} });
  img.after(layer);
  layers.set(img, layer);
  resized.observe(img);
  resized.observe(document.documentElement);
  place();
  return layer;
}
// An image still decoding would show the English over the original for a few frames, so patches are decoded first.
const decoded = (url: string) => { const i = new Image(); i.src = url; return i.decode().then(() => url, () => undefined); };
/**
 * Reveal lettering only with a decoded erase patch. Missing or failed patches leave the original visible.
 * Patches stay below every text, including lettering revealed by an earlier batch.
 */
async function show(layer: HTMLDivElement, units: Patches): Promise<boolean> { return put(layer, await decodeAll(units)); }
type Patches = [index: number, patch: string | undefined][];
/** `units` with the patches that decode. */
const decodeAll = (units: Patches): Promise<Patches> => Promise.all(units.map(async ([i, url]): Promise<Patches[number]> => [i, url ? await decoded(url) : undefined]));
/** `show` for decoded patches: whether some unit has none. */
function put(layer: HTMLDivElement, units: Patches): boolean {
  const s = layerUnits.get(layer)!;
  for (const [i, url] of units) s.erase.set(i, url ?? null);
  reveal(layer, s, units.flatMap(([i, url]) => (url ? [i] : [])));
  return units.some(([, url]) => !url);
}
/** Pending lettering follows the same erase-before-English rule as the initial batch. `part`: which part of a tall page (strip `job`) they belong to (its patches come before the others'). */
async function showInpainted(activePage: string, layer: HTMLDivElement, pending: number[], key: string, part?: number, job?: number): Promise<boolean> {
  const { patches } = (await browser.runtime.sendMessage({ type: "patches", key, ...(part !== undefined && { part, job }) })) as PatchReply;
  if (currentPage !== activePage) return false;
  return show(layer, pending.map((i): Patches[number] => [i, patches[i] ?? undefined]));
}

// --- pixel sources: a <canvas>, or an <img> showing a blob:/data: URL. The background has nothing to fetch for them: the page is encoded to a PNG here and
// sent along, and its id is its size and a hash of those bytes (a reload gives the same page a new blob URL, but the same id: a cache hit).
// A canvas is never given a context by us (that could block the viewer's own later getContext): its pixels leave through toBlob/toDataURL, which
// this script may call on a canvas the page tainted, while drawing it onto a copy and reading the copy back (getImageData) is refused.
type Pixel = { sig: string; id: string; png?: ArrayBuffer; at: number };
const seen = new WeakMap<PageEl, Pixel>();
const newThumb = () => Object.assign(document.createElement("canvas"), { width: 64, height: 96 });
let thumb = newThumb();
const blankThumb = thumb.toDataURL();
/** The whole page as PNG bytes. */
async function pngOf(el: PageEl): Promise<ArrayBuffer | undefined> {
  try {
    let from = el as HTMLCanvasElement;
    if (!isCanvas(el)) {
      if (!isImg(el)) return undefined;
      from = document.createElement("canvas");
      from.width = el.naturalWidth; from.height = el.naturalHeight;
      from.getContext("2d")!.drawImage(el, 0, 0);
    }
    const encoded = Promise.withResolvers<Blob | null>();
    from.toBlob(encoded.resolve, "image/png");
    return await (await encoded.promise)?.arrayBuffer();
  } catch { return undefined; }
}
function pixelId(png: ArrayBuffer, width: number, height: number) {
  const words = new Uint32Array(png, 0, png.byteLength >> 2), tail = new Uint8Array(png, words.length * 4);
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (let i = 0; i < words.length; i++) { a = Math.imul(a ^ words[i]!, 0x01000193); b = Math.imul(b + words[i]! | 0, 0x85ebca6b) ^ (b >>> 15); }
  for (const v of tail) { a = Math.imul(a ^ v, 0x01000193); b = Math.imul(b + v | 0, 0x85ebca6b) ^ (b >>> 15); }
  return `px:${width}x${height}:${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}`;
}
/** A cheap stand-in for the pixels, to notice a page changing without encoding all of it every second: an <img>'s src, a 64x96 thumbnail of a canvas. "" = nothing to translate yet (not loaded, not drawn: transparent). */
function sigOf(el: PageEl): string {
  if (!isCanvas(el)) return isImg(el) && el.complete && el.naturalWidth ? el.currentSrc || el.src : "";
  if (!el.width || !el.height) return "";
  try {
    const cx = thumb.getContext("2d")!;
    cx.clearRect(0, 0, thumb.width, thumb.height);
    cx.drawImage(el, 0, 0, thumb.width, thumb.height);
    const url = thumb.toDataURL();
    return url === blankThumb ? "" : `${el.width}x${el.height}:${url}`;
  } catch { // Chrome lets no extension read a canvas holding another site's image (Firefox does)
    thumb = newThumb(); // that image made the old one unreadable too
    if (!locked) { locked = true; paint(); }
    return "";
  }
}
/**
 * The id of a pixel source, "" while it has nothing to translate or is still being encoded (the encoding finishes within a few tens of ms and nudges the
 * tick). The signature is checked at most every 400 ms; the page is encoded again only when it changed, and a changed page has no id until then.
 */
function pixelSrc(el: PageEl, fresh = false): string {
  const known = seen.get(el), now = performance.now();
  if (!fresh && known && now - known.at < 400) return known.id; // not tuned: the interval of the pixel-source recheck, reader plumbing with no pass or fail
  const sig = sigOf(el);
  if (known?.sig === sig) { known.at = now; return known.id; }
  const entry: Pixel = { sig, id: "", at: now };
  seen.set(el, entry);
  if (sig) void pngOf(el).then((png) => {
    if (!png || seen.get(el) !== entry) return; // unreadable (stays no page), or changed meanwhile
    entry.png = png;
    entry.id = pixelId(png, widthOf(el), heightOf(el));
    nudge();
  });
  return "";
}
// `img.src` follows the attribute at once, `currentSrc` only after the browser has picked a candidate: an in-place swap is seen immediately.
// With srcset or <picture> the candidate actually shown (currentSrc) stays authoritative.
const srcOf = (el: PageEl): string => {
  if (isCanvas(el)) return pixelSrc(el);
  if (!isImg(el)) return backgroundOf(el)?.src ?? "";
  const src = (el.srcset || el.parentElement?.localName === "picture" ? el.currentSrc : "") || el.src || el.currentSrc || el.dataset.src || "";
  return sourceKind("img", src) === "pixels" ? pixelSrc(el) : src;
};
// --- queue: every second, visible/nearby images first
// Sources that loaded narrower than any comic page (spinners, placeholders): never sent, and a swap to one keeps the page's job (the same src may come back).
const small = new Set<string>();
let readerFetch: AbortController | undefined, readerAttempt = "", readerOwner = "";
const readerQueue: { src: string; page: string; owner: string; pixels?: { png: ArrayBuffer } }[] = []; // pixels: a blob:/data: page ahead, whose PNG only this script can make
const sentAhead = new Set<string>();
// The pill's `(n)`: of the pages ahead of the reader (at most `lookahead`, the "Pre-translate ahead" setting), n have a translation reply (see refreshAhead). `chain` are the linked next pages walked so far.
const chain: string[] = [];
let chainTarget = 0, aheadReady = 0, aheadTarget = 0, aheadBusy = false, settledAhead = "", settledReady = 0; // settledAhead: the look-ahead set whose pages each have a reply or failed for good at the last query (no more queries until it changes); settledReady: how many replied
let readerSending = false, readerRetry = 0;
function stopReader() {
  readerFetch?.abort();
  readerFetch = undefined;
  if (readerOwner) void browser.runtime.sendMessage({ type: "cancel-prefetch", owner: readerOwner }).catch(() => undefined);
  readerOwner = "";
  readerAttempt = "";
  sentAhead.clear();
  readerQueue.length = 0;
  chain.length = 0;
  settledAhead = "";
  chainTarget = 0;
}
async function sendUpcoming() {
  if (readerSending || Date.now() < readerRetry) return;
  readerSending = true;
  try {
    while (readerQueue.length && active() && !candidates().length) {
      const item = readerQueue[0]!;
      const accepted = await browser.runtime.sendMessage({ type: "prefetch", ...item });
      if (item.owner !== readerOwner) return;
      if (!accepted) { readerRetry = Date.now() + 1000; return; } // the background is full: ask again next second, not at every nudge
      readerQueue.shift();
    }
  } catch { readerQueue.length = 0; }
  finally { readerSending = false; }
}
// A comic page is at least PAGE_W (reader.ts `PAGE_MIN_WIDTH`) px wide as the file, and shown at least that wide or 60% of a narrow viewport.
const PAGE_W = PAGE_MIN_WIDTH;
const wide = (el: PageEl) => el.clientWidth >= Math.min(PAGE_W, document.documentElement.clientWidth * 0.6); // not tuned: a page is shown at least 60% of a narrow viewport wide (reader plumbing, same rule as `PAGE_MIN_WIDTH`)
/** The reader's image on screen: the first rendered, reader-sized, loaded image in view. */
function shownReader() {
  return [...document.images].find((img) => wide(img) && img.naturalWidth >= PAGE_W && onScreen(img.getBoundingClientRect()));
}
// Pages a single-page reader keeps loaded but hidden (see hiddenAhead) take the same speculative path as linked pages. They need no fetch, so
// this runs on every tick while the visible page still works. Images may still be loading and such readers keep one URL: nothing is latched,
// each call sends only the pages ahead of the page shown now that were not sent before. A blob:/data: page has no id until its PNG is encoded (srcOf is ""): a later tick sends it.
function readAhead() {
  const shown = shownReader();
  if (!shown || !active() || nextReader(document, currentPage)) return;
  const pages = hiddenAhead(shown, document.images, lookahead).map((el) => ({ el, src: srcOf(el) })).filter((p) => p.src);
  readerQueue.splice(0, readerQueue.length, ...readerQueue.filter((q) => pages.some((p) => p.src === q.src))); // after a jump, queued pages no longer ahead stay unsent
  const owner = readerOwner ||= newOwner();
  for (const { el, src } of pages) if (!sentAhead.has(src)) { sentAhead.add(src); readerQueue.push({ src, page: currentPage, owner, pixels: src.startsWith("px:") ? { png: seen.get(el)!.png! } : undefined }); }
  void sendUpcoming();
}
/**
 * Look-ahead shown in the pill. Ahead = a long strip's reading-sized images below the screen (nearest pages, capped at `lookahead` pages or their screens' worth; ready = done: every part of a tall strip is up;
 * unreadable ones are not counted); else a linked reader's next pages, up to `lookahead` (ready = the background has the reply); else a single-page reader's
 * `hiddenAhead` pages (same). A failed page is not ready. Where nothing is ahead the target is 0 and the pill shows no count.
 */
async function refreshAhead() {
  if (aheadBusy) return;
  aheadBusy = true;
  try {
    let target = 0, ready = 0, srcs: string[] = [];
    if (active()) {
      const below = readingAhead();
      if (below.length) { target = below.length; ready = below.filter((el) => state.get(el) === "done").length; }
      else if (nextReader(document, currentPage)) { srcs = chain.slice(0, lookahead); target = Math.min(chainTarget, lookahead); }
      else { const shown = shownReader(); if (shown) { const pages = hiddenAhead(shown, document.images, lookahead); target = pages.length; srcs = pages.map(srcOf).filter(Boolean); } }
      const key = srcs.join("\n");
      if (srcs.length && key === settledAhead) ready = settledReady;
      else if (srcs.length) {
        const states = (await browser.runtime.sendMessage({ type: "ready", srcs })) as ("ready" | "pending" | "failed")[];
        ready = states.filter((s) => s === "ready").length;
        // Settled: every page has its reply or failed for good. A page not yet sent (queued, or a hidden page the next look-ahead pass sends) is still to come.
        const unsent = (s: string) => readerQueue.some((q) => q.src === s) || (!nextReader(document, currentPage) && !sentAhead.has(s));
        settledAhead = srcs.length === target && !states.includes("pending") && !srcs.some(unsent) ? key : "";
        settledReady = ready;
      }
    }
    if (ready !== aheadReady || target !== aheadTarget) { aheadReady = ready; aheadTarget = target; paint(); }
  } catch { /* the count stays as it was until the next tick */ }
  finally { aheadBusy = false; }
}
async function pretranslateReader() {
  const page = currentPage;
  let doc = document, next = nextReader(doc, page);
  if (!next) return readAhead();
  if (readerAttempt === page) return;
  readerAttempt = page;
  const controller = new AbortController(), owner = newOwner();
  readerFetch = controller; readerOwner = owner;
  chainTarget = lookahead;
  const visited = new Set([page]);
  try {
    for (let i = 0; i < lookahead && next && !visited.has(next); i++) {
      visited.add(next);
      const response = await fetch(next, { credentials: "same-origin", redirect: "error", signal: controller.signal });
      if (!response.ok || response.url !== next || !response.headers.get("content-type")?.includes("text/html")) return;
      doc = new DOMParser().parseFromString(await response.text(), "text/html");
      const src = readerImage(doc, next);
      if (!src || controller.signal.aborted || currentPage !== page || !active() || candidates().length) return;
      // Do not wait for its provider: the next local analysis can overlap this page's network wait.
      readerQueue.push({ src, page: next, owner });
      chain.push(src);
      void sendUpcoming();
      next = nextReader(doc, next);
    }
  } catch { /* Speculation never puts the visible page in an error state. */ }
  finally { if (readerFetch === controller) { readerFetch = undefined; chainTarget = chain.length; } }
}
addEventListener("pagehide", stopReader);
document.addEventListener("visibilitychange", () => { if (document.hidden) stopReader(); });
/** Reading-sized and not a known placeholder: what the translator takes for a comic page. Covers, thumbnails and ads are small files shown large on narrow screens; comic pages are at least PAGE_W px wide. */
function pageSized(el: PageEl) {
  if (!isImg(el) && !isCanvas(el)) {
    if (!wide(el) || el.childElementCount || el.closest("a[href]")) return false;
    const pic = backgroundOf(el);
    if (!pic || pic.w < PAGE_W || pic.h < pic.w * PAGE_MIN_ASPECT) return false;
    const style = typeof getComputedStyle === "function" ? getComputedStyle(el) : el.style;
    const box = el.getBoundingClientRect();
    return backgroundFills(style, box.width, box.height, pic.w, pic.h);
  }
  const w = widthOf(el);
  if (!wide(el) || (w && w < PAGE_W)) return false; // cheap checks first: a canvas is read only once it is page-sized
  const src = srcOf(el);
  return /^(?:https?:|px:)/.test(src) && !small.has(src);
}
const onScreen = ({ left, top, right, bottom }: Box) => right > 0 && left < document.documentElement.clientWidth && bottom > 0 && top < innerHeight;
const pagesOnPage = () => [...document.querySelectorAll<PageEl>('img, canvas, [style*="background-image" i]')].filter(pageSized).map((el) => ({ el, box: el.getBoundingClientRect() }));
/** The pages not yet reached: below the screen, or past its side in the reading direction (left, in a right-to-left viewer; see pagesAhead): nearest first, up to `lookahead` pages or `lookahead` screens' worth along that direction (a tall strip counts as one page when it alone fills that), at most `lookahead` of them. */
function readingAhead(pages = pagesOnPage()) {
  return pagesAhead(pages.filter((p) => state.get(p.el) !== "error"), { width: document.documentElement.clientWidth, height: innerHeight }, lookahead);
}
/** The pages seen on this address, by source, in reading order: a viewer that drops the nodes of pages read still leaves them known to come before or after the ones it shows. */
let order: string[] = [];
/** The pages after `src` (`Msg.after`). A look at the document that shares no page with `order` replaces it, so a reader that shows one page at a time names none.
 *  ponytail: a later page not yet laid out at page width is not named, nor one a viewer dropped before a jump past everything it showed; their stored text counts as earlier. */
function afterOf(src: string): { after?: string[] } {
  const now = readingOrder(pagesOnPage()).map((p) => srcOf(p.el));
  if (!now.some((s) => order.includes(s))) order = now;
  else {
    let at = order.length;
    for (const s of now.toReversed()) { const i = order.indexOf(s); if (i < 0) order.splice(at, 0, s); else at = i; }
  }
  const i = order.indexOf(src), after = i < 0 ? [] : order.slice(i + 1);
  return after.length ? { after } : {};
}
function candidates() {
  const pages = pagesOnPage(), ahead = new Set(readingAhead(pages));
  return readingOrder(pages).filter(({ el, box }) => !(state.has(el) && sources.get(el) === srcOf(el)) && (onScreen(box) || ahead.has(el))).map((p) => p.el);
}
/** The image no longer shows what its translation was asked for: free its slot and tell the background to drop work not yet started. */
function abandon(img: PageEl) {
  const flight = working.get(img);
  if (!flight) return;
  working.delete(img);
  if (!img.isConnected) { state.delete(img); sources.delete(img); } // put back later with the same source, the node is a new page to translate (`candidates` skips what has a state for its source)
  void browser.runtime.sendMessage({ type: "abandon", ask: flight.ask }).catch(() => undefined);
  paint();
}
/** By `translate` request (`ask`): takes the balloons that come before its reply (`EarlyMsg`). */
const previews = new Map<string, (u?: Unit) => Promise<void>>();
browser.runtime.onMessage.addListener((m) => { if (m.type === "early") previews.get(m.ask)?.(m.unit).catch((e) => console.warn("[translator] early balloon not shown:", e)); return undefined; });
const besideOf = ({ above, below }: Near) => ({
  ...(above && { above: above.src, ...(above.rows && { aboveRows: above.rows }) }),
  ...(below && { below: below.src, ...(below.rows && { belowRows: below.rows }) }),
});
/** A neighbour can show up after its page was read (a lazy placeholder, the first screen) or show another image (a canvas repaint): where the page can join that side, it is read again with what is there now, once per neighbour source. */
function joinLate() {
  for (const [img, layer] of layers) {
    const s = layerUnits.get(layer)!;
    if (!s.open.length || working.size >= 4 || working.has(img) || state.get(img) !== "done") continue;
    // asked with both neighbours as they are now: one read with an image that is gone meanwhile is refused (`rejoin`), and a set of them is tried once
    const now: Near = {}, there = SIDES.filter((side) => { const n = neighbour(img, side); if (n) now[side] = n; return n; });
    // one taken down since stays joined, its rows are here; one that shows another page elsewhere is a neighbour no more; one being drawn again in its place is waited for
    const kept: Near = {}, box = img.getBoundingClientRect();
    let redrawn = false;
    for (const side of SIDES) {
      const had = s.near[side];
      if (!had || now[side]) continue;
      if (srcOf(had.el) === had.src) kept[side] = had; else redrawn ||= had.el.isConnected && touches(box, had.el.getBoundingClientRect(), side);
    }
    s.redrawn = redrawn ? s.redrawn ?? performance.now() : undefined;
    if (!(redrawn && performance.now() - s.redrawn! <= WAIT_PAGE) && s.open.some((side) => now[side] && now[side].src !== s.near[side]?.src) && there.some((side) => now[side]!.src !== s.tried[side])) {
      for (const side of there) s.tried[side] = now[side]!.src;
      void rejoin(img, { ...kept, ...now });
      continue;
    }
    if (!s.waits.length) continue;
    for (const side of s.waits) { const y = side === "above" ? box.top : box.bottom; if (y >= 0 && y <= innerHeight) s.seen[side] ??= performance.now(); }
    const waits = waitsAt(s).filter((side) => s.waits.includes(side)); // what is lettered stays lettered
    if (waits.length < s.waits.length) { s.waits = waits; lettering(layer); } // none is coming after all
  }
}
/** `work` for a page that already has its lettering: it stays up until the new one is whole, erases included, and stays for good if the reading fails. */
async function rejoin(img: PageEl, near: Near) {
  const page = location.href, activePage = currentPage, src = sources.get(img)!, old = layers.get(img)!, flight = { src, ask: newAsk() };
  const png = src.startsWith("px:") ? seen.get(img)?.png : undefined;
  if (src.startsWith("px:") && !png) return;
  const stale = () => currentPage !== activePage || working.get(img) !== flight || srcOf(img) !== src || layers.get(img) !== old;
  working.set(img, flight);
  paint();
  try {
    const r = (await browser.runtime.sendMessage({ type: "translate", src, page, ask: flight.ask, ...(png && { pixels: { png } }), ...besideOf(near), ...afterOf(src) })) as TranslateReply;
    if ("error" in r) return;
    const units: Unit[] = [], patches: Patches = [], open = [...(r.open ?? [])];
    for (let part = 0, got = r.units, more = r.more === true; ; part++) {
      if (stale()) return;
      const from = units.length;
      const inpainted = got.some((u) => u.pending) ? ((await browser.runtime.sendMessage({ type: "patches", key: r.key, ...(r.job !== undefined && { part, job: r.job }) })) as PatchReply).patches : {};
      for (const [i, u] of got.entries()) patches.push([from + i, u.pending ? inpainted[from + i] ?? undefined : u.patch]);
      units.push(...got);
      if (!more) break;
      const next = (await browser.runtime.sendMessage({ type: "units", key: r.key, job: r.job!, part: part + 1, from: units.length, page })) as MoreReply;
      if ("error" in next) return;
      got = next.units; more = next.more === true; open.push(...(next.open ?? []));
    }
    respell(units);
    const shown = await decodeAll(patches);
    if (stale() || (!old.dataset.error && shown.some(([, url]) => !url))) return; // a page that lost an erase is no better than the one that is up
    const swapped = SIDES.filter((side) => near[side] && srcOf(near[side].el) !== near[side].src);
    if (swapped.length) { layerUnits.get(old)!.tried = {}; return; } // read with an image that is gone: next tick asks with what is there now
    const layer = newLayer(img, units, near, open); // a joined side stays open: a neighbour that changes is read again with this page
    if (put(layer, shown)) layer.dataset.error = "1";
    layer.dataset.done = "1";
  } catch (e) { console.warn(`[translator] ${src} not read again with its neighbour: ${e}`); } finally {
    if (working.get(img) === flight) working.delete(img);
    paint();
    tick();
  }
}
async function work(img: PageEl, again = false) {
  const page = location.href, activePage = currentPage, activeErrorKey = errorKey, src = srcOf(img);
  const png = src.startsWith("px:") ? seen.get(img)?.png : undefined; // set together with the id
  if (src.startsWith("px:") && !png) return;
  const flight = { src, ask: newAsk(), offScreen: !again && !onScreen(img.getBoundingClientRect()) }, stale = () => currentPage !== activePage || working.get(img) !== flight || srcOf(img) !== src; // a placeholder on screen: this reply is not for it
  sources.set(img, src);
  // what is beside it is decided now, once: a neighbour that shows up later changes nothing
  const near: Near = {}, joinable = /^(?:https?:|px:)/.test(src);
  if (joinable) for (const side of SIDES) { const n = neighbour(img, side); if (n) near[side] = n; }
  working.set(img, flight);
  state.set(img, "working");
  if (isImg(img)) img.loading = "eager"; // Browser lazy loading must not leave queued translation waiting for an image forever.
  let later = false, redoOpen = again, draft: HTMLDivElement | undefined; // the overlay of the balloons that came before the reply, the image's own until the page's takes its place
  const dropDraft = () => { if (draft && layers.get(img) === draft) dropLayer(img); draft = undefined; };
  const { ask } = flight, preview = !again; // asked again: the old lettering stays up until the new is whole
  const endRedo = (ok: boolean) => { if (redoOpen) { redoOpen = false; settleRedo(ok); } };
  paint();
  try {
    const ready = (async () => {
      if (isImg(img) && !(img.complete && (img.src || img.currentSrc))) { // an image without a source yet (only `data-src`) calls itself complete
        const loaded = Promise.withResolvers<void>();
        img.addEventListener("load", () => loaded.resolve(), { once: true });
        img.addEventListener("error", () => loaded.reject(unreadable), { once: true });
        await loaded.promise;
      }
      if (!widthOf(img)) throw unreadable;
      await fontReady();
    })();
    void ready.catch(() => undefined); // a translation error need not wait for image readiness
    let voided = 0;
    if (preview) previews.set(ask, async (u) => {
      if (!u) { voided++; return dropDraft(); }
      const mine = voided;
      await ready;
      const patch = await decoded(u.patch!);
      if (stale() || mine !== voided || !previews.has(ask)) return; // taken back, or the page is whole, while it decoded
      respell([u]);
      if (draft) addUnits(draft, [u]); else draft = newLayer(img, [u], near, joinable ? SIDES : []); // what ends at its edges is told with the reply
      put(draft, [[layerUnits.get(draft)!.units.length - 1, patch]]);
    });
    const translation = browser.runtime.sendMessage({ type: "translate", src, page, ...(png && { pixels: { png } }), ...(again && { again: true as const }), ask, ...(preview && { early: true as const }), ...(flight.offScreen && { offScreen: true as const }), ...besideOf(near), ...afterOf(src) });
    if (!candidates().length) void pretranslateReader();
    const r = (await translation.finally(() => previews.delete(ask))) as TranslateReply;
    if (stale()) return;
    if ("error" in r) {
      dropDraft(); // a reply that failed vouches for none of its items
      state.set(img, "error");
      if (r.image) { console.warn(`[translator] skipped unreadable image ${src}: ${r.error}`); return; }
      lastError = r.error;
      await browser.storage.local.set({ [activeErrorKey]: r.error });
      return;
    }
    await ready;
    if (stale()) return;
    // The overlay starts with the first part's units. The later parts of a tall strip (`more`) are asked for one at a time and join it: the page is lettered afresh from all units so far,
    // each part shows as it comes, and the page is done (counted, `layer.dataset.done`) only after the last part. A unit is never up without its erase: text over art follows once it is inpainted.
    let layer!: HTMLDivElement, failed = false, held = 0;
    const open: Side[] = [...(r.open ?? [])];
    const inpainting: Promise<boolean>[] = []; // one per part with text over art: true = something could not be erased safely
    for (let part = 0, units = r.units, more = r.more === true; ; part++) {
      respell(units); // spellings fixed in the glossary panel this visit also reach pages that were translated or cached before
      const now: Patches = [], pending: number[] = [];
      for (const [i, u] of units.entries()) if (u.pending) pending.push(held + i); else now.push([held + i, u.patch]);
      const patches = await decodeAll(now); // before the overlay changes: a draft stays up until the page can take its place
      if (stale() || (part && layers.get(img) !== layer)) return;
      if (part) addUnits(layer, units); else layer = newLayer(img, units, near, joinable ? open : []); // `open` grows with the parts; a joined side stays in it: a neighbour that changes is read again with this page
      failed = put(layer, patches) || failed;
      if (pending.length) inpainting.push(showInpainted(activePage, layer, pending, r.key, r.more ? part : undefined, r.job).catch((e) => { console.error("[translator] inpainting failed:", e); return true; }));
      held += units.length;
      if (!more) break;
      const next = (await browser.runtime.sendMessage({ type: "units", key: r.key, job: r.job!, part: part + 1, from: held, page })) as MoreReply;
      if (stale() || layers.get(img) !== layer) return; // swapped or abandoned between parts: nothing more is asked for
      if ("error" in next) { // a later window failed: what is up stays, the page is reported like any failed translation (a tap asks again)
        layer.dataset.error = "1";
        state.set(img, "error");
        lastError = next.error;
        await browser.storage.local.set({ [activeErrorKey]: next.error });
        return;
      }
      units = next.units;
      more = next.more === true;
      open.push(...(next.open ?? []));
    }
    const finish = async (unsafe: boolean) => {
      if (currentPage !== activePage || layers.get(img) !== layer) return endRedo(false);
      // A bubble that could not be erased safely keeps its original lettering. That is local to this image: later pages
      // (often the same <img> on single-page readers, without a URL change) must keep translating.
      if (unsafe) { layer.dataset.error = "1"; console.warn(`[translator] kept original text in some bubbles of ${src}: no safe erase`); }
      state.set(img, "done");
      layer.dataset.done = "1";
      translated.add(src);
      if (again) endRedo(true);
      paint();
      tick();
      if (!lastError) await browser.storage.local.set({ [activeErrorKey]: "" });
    };
    later = inpainting.length > 0;
    if (later) void Promise.all(inpainting).then((unsafe) => finish(failed || unsafe.includes(true))).catch(console.error);
    else await finish(failed);
  } catch (e) {
    if (stale()) return;
    dropDraft();
    state.set(img, "error");
    if (e === unreadable) { console.warn(`[translator] skipped unreadable image ${src}`); return; }
    lastError = String(e);
    await browser.storage.local.set({ [activeErrorKey]: String(e) });
  } finally {
    if (!later) endRedo(false); // with pending erase patches `finish` ends it
    if (working.get(img) === flight) {
      working.delete(img);
      // The reply came while a placeholder was shown: nothing was drawn, so when this src returns it is asked again (the background kept the job or its result).
      if (srcOf(img) !== src && state.get(img) === "working") { state.delete(img); sources.delete(img); }
    }
    paint();
    tick();
  }
}
const dropLayer = (img: PageEl) => { const layer = layers.get(img)!; resized.unobserve(img); unmirror(layerUnits.get(layer)!); layer.remove(); layers.delete(img); };
/** The reader showed another page in the same <img> (or dropped it): its old English must go now, even while paused, and a translation still waiting its turn in the
 *  background is cancelled instead of delaying the new page. A swap to a known small placeholder keeps the job: the same src may come back. */
function sync() {
  for (const [img, { src }] of working) if (!img.isConnected || (src !== srcOf(img) && !small.has(srcOf(img)))) abandon(img);
  for (const img of layers.keys()) if (sources.get(img) !== srcOf(img) || !img.isConnected) {
    dropLayer(img);
    state.delete(img); sources.delete(img); // the same picture may come back (a canvas cleared and drawn again): it is asked for again, from the store
  }
}
function tick() {
  const page = location.href.split("#")[0]!;
  if (page !== currentPage) {
    stopReader();
    for (const img of working.keys()) abandon(img);
    const otherSeries = series(currentPage) !== series(page);
    currentPage = page;
    if (otherSeries) { renames.length = 0; glossary.hide(); } // another work: its panel rows and spelling fixes belong to the one left
    const key = siteKey(page), changedSite = key !== enabledKey;
    enabledKey = key; errorKey = `error:${page}`;
    lastError = ""; locked = false; paused = pausedFor(key); original = false; translated.clear(); order = []; redo = "";
    for (const img of layers.keys()) dropLayer(img);
    state = new WeakMap();
    if (auto && !changedSite) void browser.storage.local.set({ [errorKey]: "" });
    if (changedSite) {
      void loadBar(key);
      auto = false;
      void browser.storage.local.get(key).then((s) => {
        if (currentPage === page) { auto = s[key] === true; paint(); }
      });
    }
    paint();
    return;
  }
  sync();
  place();
  void refreshAhead();
  if (reached() !== reachedShown) paint(); // scrolled to another page
  if (!active()) return;
  for (const [img, flight] of working) if (flight.offScreen && onScreen(img.getBoundingClientRect())) { flight.offScreen = false; void browser.runtime.sendMessage({ type: "shown", ask: flight.ask }).catch(() => undefined); }
  joinLate();
  // Pages translate in parallel in the background, with original-language context.
  for (const img of candidates().filter((c) => !loading(c)).slice(0, Math.max(0, 4 - working.size))) void work(img);
  if (!candidates().length) { if (!working.size && translated.size) void pretranslateReader(); else readAhead(); } // hidden pages need no fetch: look ahead while the visible page still works
  if (readerQueue.length) void sendUpcoming();
}
setInterval(tick, 1000);
// A reader flips pages by changing `src` or toggling display, and the next image arrives by `load`: react then, not on the next second.
// The old English leaves in the mutation's own frame; the rest (abandon, new work, look-ahead) runs from a coalesced tick.
let nudged = false;
const nudge = () => { if (!nudged) { nudged = true; setTimeout(() => { nudged = false; tick(); }, 50); } };
new MutationObserver((muts) => {
  const pageLike = (n: Node) => n.nodeName === "IMG" || n.nodeName === "CANVAS" || (n instanceof Element && (n.matches('[style*="background-image" i]') || !!n.querySelector('img, canvas, [style*="background-image" i]')));
  const imgs = muts.some((m) => m.type === "childList" ? [...m.addedNodes].some(pageLike) : pageLike(m.target));
  if (!imgs) return;
  sync();
  nudge();
}).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["src", "srcset", "style", "class", "hidden"] });
document.addEventListener("load", (e) => {
  const img = e.target as HTMLImageElement;
  if (img.localName !== "img") return;
  if (img.naturalWidth && img.naturalWidth < PAGE_W) small.add(srcOf(img));
  nudge();
}, true);

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes[enabledKey]) {
    auto = changes[enabledKey]!.newValue === true;
    if (auto) lastError = "";
    else { setPaused(false); original = false; }
    paint();
    if (auto) tick();
  }
  const moved = changes[barKey(enabledKey)];
  if (moved) { const at = barAtOf(moved.newValue); if (drag) pending = { at }; else { barAt = at; placeBar(); } } // dragged in another tab of this site
  if (changes.ahead) lookahead = aheadOf(changes.ahead.newValue);
  if (changes.editGlossary) { glossaryOn = changes.editGlossary.newValue === true; paint(); }
  if (changes.settings) stopReader(); // another provider or model (or a new look-ahead): what was read ahead belongs to the old one; the page on screen keeps translating
  if (changes.userFonts) { userFonts = userFontsOf(changes.userFonts.newValue); broken.clear(); }
  if (changes.voices) wantedVoices = changes.voices.newValue;
  if (changes.stretch) stretch = changes.stretch.newValue === true;
  if (changes.pictures) moreVoices = changes.pictures.newValue === true;
  if (changes.font || changes.userFonts || changes.voices || changes.stretch || changes.pictures) {
    if (changes.font) wanted = changes.font.newValue;
    font = fontOf(wanted);
    if (auto || working.size || layers.size) void fontReady().then( // also with no overlay up yet: a page being translated is lettered in it
      () => { for (const layer of layers.values()) lettering(layer); });
  }
});
const initialPage = currentPage, initialKey = enabledKey;
void loadBar(initialKey);
browser.storage.local.get([initialKey, "font", "userFonts", "voices", "stretch", "pictures", "ahead", "editGlossary"]).then((s) => {
  if (currentPage === initialPage) {
    auto = s[initialKey] === true; paused = pausedFor(initialKey);
    if (auto) void browser.storage.local.set({ [errorKey]: "" });
    paint();
  }
  userFonts = userFontsOf(s.userFonts);
  wantedVoices = s.voices;
  stretch = s.stretch === true;
  moreVoices = s.pictures === true;
  wanted = s.font;
  font = fontOf(wanted);
  lookahead = aheadOf(s.ahead);
  glossaryOn = s.editGlossary === true;
  paint();
  tick();
});
