// Content script: translate reading-sized images near the viewport on enabled sites.
import "./ext";
import type { MoreReply, PatchReply, TranslateReply } from "./ext";
import { series } from "./series";
import type { Unit } from "./pipeline";
import { airFor, AIR_DEFAULT, centred, ellipseRegion, englishBreaks, fillSize, largest, layoutAt, layoutChat, letteringEm, OUTLINE, overflowBy, REACH, rectRegion, ringColour, settle, sharedSizes, spanRegion, tightest, widen, type Layout, type Metrics, type Region } from "./typeset";
import { aheadOf, DEFAULTS, FACES, FONT_IDS, FONTS, fontSpec, isUserFont, siteKey, userFace, userFontsOf, userKey, type FontId, type UserFont } from "./settings";
import { fromBase64 } from "./fontfile";
import { aheadLabel, hiddenAhead, newOwner, nextReader, PAGE_MIN_WIDTH, pagesAhead, readerImage, readingOrder, sourceKind, type Box } from "./reader";
import { respellUnit, type Rename } from "./glossary";
import { pressGesture } from "./press";
import { barAtOf, barKey, DRAG_PX, EDGE, snap, topFor, type BarAt } from "./bar-place";
import { glossaryCss, glossaryUi } from "./glossary-panel";

// A page of the comic: an <img>, or a <canvas> a viewer draws its pages on.
type PageEl = HTMLImageElement | HTMLCanvasElement;
const isCanvas = (el: PageEl): el is HTMLCanvasElement => el.localName === "canvas";
const widthOf = (el: PageEl) => isCanvas(el) ? el.width : el.naturalWidth, heightOf = (el: PageEl) => isCanvas(el) ? el.height : el.naturalHeight;
type State = "working" | "done" | "error";
let state = new WeakMap<PageEl, State>();
const layers = new Map<PageEl, HTMLDivElement>();
// Single-page readers swap `src` on one <img> without a URL change: state, layers and replies belong to the source they were made for.
const sources = new WeakMap<PageEl, string>();
const unreadable = new Error("Reading image failed");
// Foreground translations awaiting their reply, by image. An entry leaves when its reply is in or its image is abandoned (then the call is stale).
const working = new Map<PageEl, { src: string }>();
let currentPage = location.href.split("#")[0]!;
let enabledKey = siteKey(currentPage), errorKey = `error:${currentPage}`;
let auto = false, paused = false, original = false, font: FontId = DEFAULTS.font, done = 0, lastError = "";
// "translate again" (long press on TL): "run" from the press until the new overlay is up, "done" for about 2 s after (see work(), settleRedo)
let redo: "" | "run" | "done" = "";
// Speculation, look-ahead and new work run only while the site is on, not paused, the tab shown and no error standing.
const active = () => auto && !paused && !document.hidden && !lastError;
// The lettering font and the look-ahead have their own storage keys: the content script never reads the settings (provider keys).
// An imported font is the one asked for only while it is in the `userFonts` list and its bytes read (`broken`: the ones that didn't, until the
// list changes again, e.g. a re-import); `wanted` is the stored choice, kept for when the list changes.
let userFonts: UserFont[] = [], wanted: unknown, allCaps = false; // `allCaps`: the options page's ALL CAPS switch (own storage key)
const broken = new Set<string>();
const fontOf = (v: unknown): FontId => FONT_IDS.find((id) => id === v) ?? (isUserFont(v) && !broken.has(v) && userFonts.some((f) => f.id === v) ? v : DEFAULTS.font);
let lookahead = DEFAULTS.ahead; // pages translated ahead of the one on screen: strips, hidden pages of a single-page reader, linked next pages; 0 = none
let glossaryOn = false; // the "Edit glossary on pages" switch (own storage key `editGlossary`, like the font and the look-ahead)

// Line-height ratios live in FONTS, settings.ts (an imported font's in its `userFonts` entry): typeset.ts breaks lines for exactly the CSS pitch. The style and the bar are
// built detached and joined to the page by paint() once its site is enabled: on other pages nothing shows the extension is there.
// TEXT_STROKE: the lettering's CSS stroke, and the share of the size layout reserves around free text (`effectShare`). BG_RING: the ring in the page's background colour over rebuilt art.
// Rendering weights, sizes of a drawing with no pass or fail: no test or pair isolates them, and none is a cut-off. TEXT_STROKE 0.035 em (0.3.0 cf26ace: 'light foreground-coloured thickening keeps the default black and crisp'): mutation (phase-4 code, 50 suite
// pages, 21 ja-fix) of the layout pad `ct.effect.caption`: ±10% change none of 4 pages, half (0.0175) 0+1 page (2 parts, size ≤1%), double (0.07) 0+1 (3 parts, ≤2%), off (no pad) 1+1 (4 parts, ≤2%). BG_RING 0.09 em (0.3.8 406b4ec: the ring in the page's background
// colour over rebuilt art, also its layout pad `ct.effect.stroke`): -10% changes 0+5/1+15 pages (5 parts, size ≤14%), +10% 0+2 (2 parts, ≤7%), off 1+15 (43 parts, ≤27%).
const TEXT_STROKE = 0.035, BG_RING = 0.09;
const style = document.createElement("style");
style.textContent = `
.tl-layer{position:absolute;pointer-events:none;z-index:2147483000;overflow:hidden}
.tl-layer.tl-hidden{display:none}
.tl-patch{position:absolute;background-size:100% 100%}
.tl-text{position:absolute;white-space:pre;text-align:center;transform:translate(-50%,-50%);font-family:var(--ff);font-weight:var(--fw);font-size:calc(var(--u,1px)*var(--s,16));line-height:var(--lh);-webkit-text-stroke:${TEXT_STROKE}em currentColor}
.tl-caps .tl-text{text-transform:uppercase}
.tl-text.tl-chat{text-align:left;transform:translate(0,-50%)}
.tl-bar{position:fixed;right:10px;bottom:calc(10px + env(safe-area-inset-bottom, 0px));z-index:2147483001;display:flex;gap:6px;font:600 14px sans-serif}
.tl-bar button{border:0;border-radius:18px;padding:8px 12px;background:#222c;color:#fff;box-shadow:0 1px 4px #0006;font-variant-numeric:tabular-nums;-webkit-user-select:none;user-select:none;touch-action:none}
.tl-bar button.tl-on{background:#fdb8ca;color:#4a1026}
${glossaryCss}
.tl-bar,.tl-bar button,.tl-gl,.tl-gl input,.tl-gl button{font-family:"TL UI",sans-serif}`;
// The bar's and the name list's face, the options page's own (Nunito): sent to the page as data like the lettering faces (see `faces`), once the bar is up. The system font shows until then, and if it fails.
let uiFace: Promise<unknown> | undefined;
const loadUiFace = () => uiFace ??= fetch(browser.runtime.getURL("fonts/Nunito-Latin.woff2")).then((r) => r.arrayBuffer()).then((b) => new FontFace("TL UI", b, { weight: "400 800" }).load()).then((f) => document.fonts.add(f)).catch(() => undefined);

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
  const ahead = aheadLabel(aheadReady, aheadTarget);
  autoBtn.textContent = paused ? "TL off" : lastError ? "TL ⚠" : redo === "run" ? "TL ↻ Retranslating…" : redo === "done" ? "TL ✓ Retranslated" : busy ? `TL … ${done}${ahead}` : `TL ✓ ${done}${ahead}`;
  autoBtn.title = lastError || (paused ? "Resume translation on this page" : "Pause translation on this page");
  autoBtn.setAttribute("aria-pressed", String(auto && !paused));
  glossary.button.hidden = !glossaryOn;
  if (!glossaryOn) glossary.hide();
  origBtn.classList.toggle("tl-on", original);
  origBtn.setAttribute("aria-pressed", String(original));
  for (const layer of layers.values()) layer.classList.toggle("tl-hidden", !auto || paused || original);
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
  if (lastError && !paused) {
    alert(`Translator: ${lastError}`);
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
const WIDTH = new Map<string, Map<string, number>>(); // by font and case
const canvas = document.createElement("canvas").getContext("2d")!;
function metrics(id: FontId): Metrics {
  const f = fontSpec(id, userFonts, allCaps), key = `${id} ${f.caps}`, memo = WIDTH.get(key) ?? WIDTH.set(key, new Map()).get(key)!, spec = `${f.weight} 100px ${f.stack},sans-serif`;
  const measure = (word: string) => {
    let w = memo.get(word);
    if (w === undefined) { canvas.font = spec; w = canvas.measureText(f.caps ? word.toUpperCase() : word).width / 100; memo.set(word, w); }
    return w;
  };
  return { measure, space: measure(" "), lh: f.lh };
}
function styleFont(layer: HTMLDivElement) {
  const f = fontSpec(font, userFonts, allCaps);
  layer.classList.toggle("tl-caps", f.caps);
  layer.style.setProperty("--ff", `${f.stack},sans-serif`);
  layer.style.setProperty("--fw", String(f.weight));
  layer.style.setProperty("--lh", String(f.lh));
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
    fontsReady.set(id, Promise.race([Promise.allSettled(isUserFont(id) ? [userFaceOf(id)] : FONTS[id].stack.split(",").map((name) => face(name))), timeout.promise]));
  }
  return fontsReady.get(id)!;
}
/** The lettering font, loaded; an imported one whose bytes can't be read gives way to the default font. */
async function fontReady() {
  await loadFonts(font);
  if (font !== fontOf(wanted)) { font = fontOf(wanted); await loadFonts(font); }
}

// Centre and half-extent of where the English may go. The detected bubble box can include a tail or a neighbouring
// bubble, so the block is centred on the original lettering and only extends as far as the area allows on each side.
function extent(u: Unit, W: number, H: number) {
  // lettering with a glow is centred on the rows of its face (`LetterStyle.ink`): the unit's box is the erased glow, which reaches further below or above the glyphs than the other way
  const b = u.box, a = u.area, f = u.style?.ink ?? b, cx = (b.x1 + b.x2) / 2, cy = (f.y1 + f.y2) / 2;
  const hw = Math.max((b.x2 - b.x1) / 2, Math.min(cx - a.x1, a.x2 - cx)), hh = Math.max((b.y2 - b.y1) / 2, Math.min(cy - a.y1, a.y2 - cy));
  return { cx, cy, hw: Math.min(hw, cx, W - cx), hh: Math.min(hh, cy, H - cy) };
}
// The docs of the constants below read as the legend at the top of typeset.ts does ("A+B/C+D pages", "user -10% / +10%": after / before better+preferred, 'before' = the value in the code).
/**
 * The room of a bubble with no measured interior (`regionOf`): the ellipse inscribed in its area at `share` of the half-extents, `air` of the half-width kept off its edge (bigger would leave rectangular captions, which are labelled speech too). 11 pages use it (2 ja-fix, 9
 * validation). Sizes, no pass or fail. Mutation: share -10% (0.855) changes 2+8/2+9 pages (19 parts, size ≤16%), +5% (0.9975) 2+8 (20 parts, ≤29%), off (the whole area) 2+8 (20 parts); air -10% 0+1 (1 part), +10% 0+1 (1 part), off 1+8 (19 parts). User share -10%:
 * either 2, both bad 1 (korean-116 p1 'why is it small and not centered'); +5%: before 1+0 (ja-b1 p104: 20 px 4 lines against 14 px 2 lines), either 2 (the notes on those pairs are about the inpainting of ja-b1 p120). No test fails at ±10%.
 */
const ELLIPSE = { share: 0.95, air: 0.03 };
/**
 * Inset of a caption's lettering rectangle from its container, each side, as a share of the container's width (`x`) and height (`y`), so a snug fit does not look cramped or touch the border (0.3.8 406b4ec: 'container, not OCR rectangle'). Sizes. Only 2 validation
 * pages evaluate it (no ja-fix): `x` ±10% change none, off 0+2 (2 parts, size ≤8%); `y` ±10% and off change none. No pair, no test.
 */
const CAPTION_INSET = { x: 0.04, y: 0.025 };
/**
 * Inset of the rectangle of the last case of `regionOf` (a chat unit without a measured interior), as a share of the half-width (`x`) and half-height (`y`). Never reached: no page of the 50 evaluates it (±10% and off change none), no pair, no test. Kept as inherited
 * (0.3.0 cf26ace): the rectangle must exist for a chat unit whose balloon was not measured.
 */
const FREE_INSET = { x: 0.08, y: 0.05 };
/**
 * When a measured interior's centroid lies outside its spans (a C), rows wider than this share of the widest row are the roomy band the block is re-centred in. Never in band: no page of the 50 evaluates it. Kept: without it such a unit is left unplaced (test "an interior
 * whose centroid lies outside it (a C) is lettered on its widest row, not left unplaced" fails with the rule off; ±10% fail no test). No nearest pass or fail exists.
 */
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
    const a = u.area, ax = (a.x2 - a.x1) * CAPTION_INSET.x, ay = (a.y2 - a.y1) * CAPTION_INSET.y;
    return rectRegion(Math.max(0, a.x1 + ax), Math.max(0, a.y1 + ay), Math.min(W, a.x2 - ax), Math.min(H, a.y2 - ay));
  }
  const { cx, cy, hw, hh } = extent(u, W, H);
  // a speech bubble is an oval whose outline we can't see: letter inside the ellipse inscribed in its area (bigger would
  // leave rectangular captions, which are labelled speech too). Free text fills a rectangle, inset like the lettering
  // in a caption box (a snug fit looks cramped and touches the border).
  if (isBubble(u.kind) && !u.chat) return ellipseRegion(cx, cy, hw * ELLIPSE.share, hh * ELLIPSE.share, hw * ELLIPSE.air);
  const ax = hw * FREE_INSET.x, ay = hh * FREE_INSET.y;
  return rectRegion(cx - hw + ax, cy - hh + ay, cx + hw - ax, cy + hh - ay);
}

type Placed = { u: Unit; lay: Layout; cx: number; cy: number; bottom: number; stroke: boolean; at: (size: number) => Layout | null; more?: Placed[] };
/**
 * The glyph sizes `sourceEm` assumes: `default` px for a unit with no measured glyph height (never reached on the 50 pages), `em` the factor from the glyph's ink height to its em where no halo measurement gives it. Only the pad of outline and glow follows from them (a
 * size, no pass or fail): `em` -10% changes 0+2/21+29 pages (2 parts, size ≤6%), +10% 0+1 (2 parts, ≤1%); `default` none. No pair, no test.
 */
const GLYPH = { default: 24, em: 1.4 };
/**
 * Thinnest (`min`) and thickest (`max`) outline, in em, kept when the halo's em is known (the pale rim keeps dark lettering readable over art; 0.3.5 ae52439: 'clamp outline width to 0.15 to 0.25 em, preserving a solid white rim over art'). Weights, no pass or fail. 4 pages evaluate it
 * (1 ja-fix): `min` ±10% and off change none; `max` ±10% and off change 1+0 pages (1 part, size ≤3%). No pair, no test.
 */
const OUTLINE_EM = { min: 0.15, max: 0.25 };
// Effects are measured in source pixels, then scale with the lettering rather than the reader's zoom. A halo read from the
// mask itself (`style.em`) carries the source glyph size, because the unit's line height is no guide where the halo joins
// a column's glyphs into one run; it is never thinner than 0.15 em, as the pale rim is what keeps dark lettering readable
// over art, nor thicker than 0.25 em.
const sourceEm = (u: Unit) => u.style?.em ?? Math.max(1, (u.glyphH ?? GLYPH.default) * GLYPH.em);
const outlineEm = (u: Unit) => { const o = u.style?.outline; return !o ? 0 : u.style?.em ? clamp(o.width / u.style.em, OUTLINE_EM.min, OUTLINE_EM.max) : o.width / sourceEm(u); };
const effectShare = (u: Unit) => Math.max(outlineEm(u), (u.style?.glow?.radius ?? 0) / sourceEm(u), u.stroke && !u.style?.outline ? BG_RING : !isBubble(u.kind) && !u.chat ? TEXT_STROKE : 0);
/**
 * A tall unit whose median interior row (share of the page's width) is under this is narrow: it is set wider than its interior (see `layOut`). The doc of 0.3.14 measured to two decimals: the nearest narrow have 0.07 (ja-fix p68, p69), the nearest wider 0.08
 * (ja-b1 p13, zh-b1 p13, ja-fix p3, p5). Re-measured to four decimals on the phase-4 capture (197 tall CJK units with an interior, of 209 with one; `fixtures/scratch/LayoutMut/data/units11`): nearest narrow 0.0797 (ja-b1 p13 'Lucky me!', zh-b1 p13, ja-fix p7 unit 6, ja-fix p9 unit 3), -0.4%; nearest wider 0.0805 (ja-fix p3 unit 8, ja-fix p11 units 2 and 7), +0.6%:
 * THIN on both sides, on the data itself (tuned on ja-fix; ja-b1 and zh-b1 are validation pages). Mutation (phase-4 code): -10% (0.072) changes 8+3/21+12 pages (19 parts), +10% (0.088)
 * 9+3 (18 parts), off (no unit narrow) 19+5 (93 parts). Tests: "each utterance is lettered in the room it measured on its own, not in a cut of the balloon between the box centres" and "a word is cut only where whole words reach under 1.16 times the readable minimum, however much a
 * cut would gain" fail at -10%; none at +10%. No user pair of this number alone.
 */
const NARROW_W = 0.08;
/**
 * The least gap between two lines of different parts of one balloon, in em of the larger size (the user's "about 0.3 em"): closer, the parts shrink together by `SHRINK` or merge into one block (see `layOut`). A specification, no pass or fail. Mutation (phase-4 code, 15 pages that
 * evaluate it, 14 ja-fix): ±10% change 1+0 pages (2 parts, size ≤15%), off (parts never shrink for clearance) 5+0 (12 parts, size ≤40%). No test fails at ±10% (test "parts clear each other by 0.3 em beyond their outlines, not just their glyphs" pins the clearance at 0.3, not its edges).
 */
const PART_GAP = 0.3;
/**
 * A balloon of several utterances is one block, not parts, where the block would letter this many times bigger than its smallest part
 * (the size each part ends at, shared and cleared: a part has only its own room, narrow for a long text). Measured on the suite's
 * about 25 two-utterance balloons (block size over the smallest part, after the overflow of `OUTLINE`): 0.35 to 1.18 for all but the one
 * below, parts in every one (ja-fix p24 'If you die', 1.18, the user preferred its parts to v0.4.2's); ja-fix p68 'Even normally it reaches deep…' 1.28 and
 * the same balloon in the earlier reply, 'And in a position…' 1.43, are the two the user judged: "parts set much smaller than one block, old
 * (one block) better". 1.23 is the geometric middle of 1.18 and 1.28, 4% from each: THIN, and the two failures are one balloon (the user's
 * pending sets moved it between parts and block at ±10% of ceil, air_floor and line_orphan_len: it sat on the minimum, 14.1 against 14.08).
 * Tuned on ja-fix; no other work has a ratio above 1.0.
 * THIN, and on one balloon only: the failure side is ja-fix p68 'Even normally it reaches deep…', which no other work or page repeats (the suite has about 25 two-utterance balloons; none other has a ratio above 1.18), so the number rests on one tuning balloon and no validation
 * page decides it. Mutation: not run for this number (it is new in phase 9). Tests: ±10% (1.107, 1.353): at 1.107 four tests fail ("a balloon of two utterances is lettered as parts, each in the column of its source", "a balloon whose text boxes overlap in both axes is lettered as
 * parts too, where they fit", "a balloon is one block only where its parts cannot both reach the readable minimum", "each utterance is lettered in the room it measured on its own, not in a cut of the balloon between the box centres"), none at 1.353. The ±10% blind sets of `ceil`, `air_floor`
 * and `line_orphan_len` each moved ja-fix p68 between parts and block, the same unit.
 */
const BLOCK_OVER = 1.23;
/**
 * The readable minimum (`layOut`: below it a layout is impossible at readable size; `WHOLE_FROM` and every shrink loop are multiples of it) is at least `px` and `share` of the page's width (14 px at 1280): the suite's pages are all wide enough that `share` decides. Size, no pass or fail
 * (0.3.0 cf26ace). `share`: mutation (phase-4 code) -10% (0.0099) changes 17+9/21+29 pages (37 parts, size ≤39%), +10% (0.0121) 16+3 (41 parts, ≤59%); user -10%: after 1+0, before 2+0 (ja-fix p39 'after better', p7 and ja-b1 p104 the current value), +10%: after 1+0, before 2+0 (zh-soshiki-2 p6 'after
 * better': 'I think I always preferred B in this one. Now I like A more'; ja-fix p3 and p12 the current value). Tests: "a word is cut only where whole words reach under 1.16 times the readable minimum, however much a cut would gain" and "an overprint that clears at exactly the readable minimum
 * is resolved there, not left because the next 8% step would cross it" fail at ±10%, two more at -10%. `px`: ±10% change no page of 50, no test.
 */
const MIN_SIZE = { px: 6, share: 0.011 };
/**
 * The largest English size on a page, a share of its width (102 px at 1280): caps the fill size and the size of tall and shared units (0.3.0 cf26ace). Size, no pass or fail. Mutation (phase-4 code): -10% (0.072) changes 12+14/21+29 pages (112 parts, size ≤38%), +10% (0.088) 14+15 (79 parts, ≤38%). User -10%: after 1+0,
 * before 1+1; +10%: after 1+0, before 0+2 (ja-fix p68, the parts-or-block balloon, was 'after better' at both; ja-b1 p37, ja-fix p3, es-121 p1 and ja-fix p6 went the current value's way). Test: "lettering far larger than the page's usual may pass the page's size ceiling, but not 1.5 times it" fails at +10%.
 */
const CEIL = 0.08;
/**
 * The floor that lifts tiny glyph readings (furigana, one-glyph lines) so they do not shrink the text to a speck: the page's median glyph height times `glyph`, kept between `min` and `max` of the page's width (0.3.0 cf26ace). Sizes, no pass or fail. Mutation (phase-4 code): `max` -10% changes 0+2/21+29
 * pages (2 parts, size ≤2%), +10% 0+1 (1 part); `min` ±10% 0 (2 parts move ≤0.10 px); `glyph` -10% 0+3 (4 parts, ≤10%), +10% 0+2 (4 parts). Validation pages only: no ja-fix page moves. No pair, no test.
 */
const FLOOR = { max: 0.055, min: 0.022, glyph: 1.1 };
/**
 * A vertical-CJK room is tall (sized from its interior alone, centred, with the narrow-dialogue rules) when its height is over this times its half-width at the middle (1.3 times its width). The 0.3.0 doc: nearest not tall 2.46 (ja-fix p12 'Wai—!!', a part in its own room, -5.4% from the cut-off); nearest tall 2.69 (ja-fix p11,
 * +3.5%): THIN on the pass side, both tuning pages; 299 CJK units on 50 pages. Re-measured on the phase-4 capture (209 CJK units with a whole interior, parts in their own rooms not replayed): nearest tall 2.676 (ja-fix p8 'Hya!! Yes— yes!!', +2.9%), nearest not tall 2.35 (zh-b1 p125 unit 5, -9.6%). Mutation (phase-4 code): -10% (2.34) changes 0+1/21+14 pages (1 part, size ≤9%), +10% (2.86) 0+2 (3 parts, one moves 63 px), off (no room tall) 21+13 (217 parts, ≤46%). Test: "the parts of a balloon share a size, also those
 * of two lobes joined by a neck" fails at -10%. The width is probed 1 px either side of the centre row (+1 px changes 2 ja-fix pages by ≤4%: not tuned).
 */
const TALL = 2.6;
/**
 * A unit lettered much larger than the page's usual (a shout in big type, a title) is sized from its own glyphs: `from` the glyph height over the page's median at which its ceiling starts to grow (times `loud`, up to `max` times the page's), `air` the `loud` value above which it gets `airShare` of air instead
 * of the usual (loud 1.3 = the glyph 1.56 times the page's median). One cut-off, written as two numbers. Nearest: pass 1.301 (es-121 p2 unit 11, glyph 64 against a median of 41: 0.1% over `air`); nearest fail 1.290 (ja-b2 p18 unit 2, 65 against 42: -0.8%): THIN both sides, over all captured units of the
 * phase-4 capture (tall units are never loud and are included, so a listed value may not count). No ja-fix page has a loud unit (0 of 3 ja-fix pages that evaluate it change). Mutation: `from` -10% changes 0+7/3+19 pages (12 parts, size ≤8%), +10% 0+4 (4 parts, ≤37%), off (no unit loud) 0+6 (13 parts); `max` ±10% 0 of 22; `airShare` -10% none, +10% 0+1
 * (1 part). No pair. Test: "lettering far larger than the page's usual may pass the page's size ceiling, but not 1.5 times it" fails at `max` +10%.
 * `latin`: a loud unit of a Latin source never grows past this times its glyph height, but keeps the page's ceiling where that is larger. 1.27 = 1 / 0.79, the Wild Words capital height in em: English capitals as tall as the source's (the fill takes 95% of it: lettering ends at 0.95). Root cause: `ceil * loud` scales the PAGE's
 * ceiling by the unit's glyph over the page's median, so a unit 1.8 times the page's usual was allowed 1.9 times its own size (korean-116 p3 'AAH!': glyph 44, 80.5 px, English capitals 1.45 times the source's; HEAD 54.5 px, 0.98). A user-approved rule (blind pairs of 2026-10-30, set p9layout: English near the source's size on manhwa), tuned on validation pages:
 * ja-fix has no loud Latin unit, a Japanese, Chinese or Korean source is untouched (no book unit changes). English capitals over the source's height: nearest pass 1.03 ('YOU BITCH!' korean-116 p2, either fine; 'I'M SO HAPPY!' 1.08, the larger preferred for its glow, size neutral), nearest fail 1.07 ('UGH' es-121 p2: HEAD's 0.83 better) and then 1.33-1.45 ('WH— WHAT?', 'FINE.', 'AAH!':
 * HEAD's better): THIN, pass and fail overlap, so the value is the principled one (capitals as tall as the source's), not a fitted one. Test: "a loud Latin-source unit is lettered no larger than its source, a Japanese one keeps the page ceiling's growth".
 */
const LOUD = { from: 1.2, max: 1.5, air: 1.3, airShare: 0.04, latin: 1.27 };
/**
 * English size caps from the source lettering: `latin` times the glyph's ink height for a Latin source (the ink is only the capital height, about 0.7 em, set in capitals), `cjk` times it for a CJK source (the ink height is the em), `other` the share of the page's width for a unit with no usable glyph height (0.3.0 cf26ace).
 * Sizes, no pass or fail. Mutation (phase-4 code): `latin` -10% (1.35) changes 0+8/1+13 pages (33 parts, size ≤31%), +10% (1.65) 0+7 (14 parts, ≤10%); `cjk` -10% 0+2/3+7 (2 parts), +10% 0+1 (1 part); `other` -10% 0+6/0+6 (8 parts), +10% 0+6 (8 parts): validation pages only. User `latin` -10%: after 0+3 (korean-116 p3 and p2,
 * es-121 p3: the lower value was preferred in all three, a tie-breaker; Spanish validation pages, not tuned on, so not moved); +10%: before 0+1, either 2. No test fails at ±10%.
 */
const CAP = { latin: 1.5, cjk: 1.4, other: 0.055 };
/**
 * A bubble text of this many words or more is long dialogue (the block takes `TALL_HEIGHT` of the room and, in a tall or shared bubble, the least air). A count: nearest pass 6 words (28 units of the suite; ja-fix p3 unit 1, ja-fix p5 unit 4), nearest fail 5 words (48 units; ja-fix p4 unit 4 'Geez♥ Making such adorable reactions♥', ja-b1 p37 unit 1): 17% from the
 * cut-off, a whole number. Mutation (phase-4 code): -1 changes 8+5/21+28 pages (16 parts, size ≤8%), +1 4+4 (10 parts, ≤6%), off (no dialogue long) 21+11 (89 parts, ≤20%). No pair, no test fails at ±1.
 */
const LONG_WORDS = 6;
/**
 * Air off the outline of tall or shared bubbles, a share of the smaller side: `long` for long dialogue (4%: the 6 px floor decides under 150 px), `short` for the rest (6%), and `shortText` the length in characters up to which a text in a narrow bubble keeps `AIR.narrow` of the widest row instead of the floor. The 4% has a
 * before/after on ja-b1 p13 and zh-b1 p13 (left cap height 15.1 to 16.0 and 12.4 to 13.3 against the official 16.9, 0.3.2 9b9e505; both validation pages); the 6% is the old value. Mutation (phase-4 code): `long` -10% changes 7+1/21+12 pages (9 parts), +10% 6+3 (12 parts); `short` -10% 8+6/21+13 (24 parts), +10% 10+5 (27 parts);
 * `shortText` -1 none, +1 1+0 (1 part, ≤3 px), off (no text short) 14+1 (34 parts, ≤43%). Nearest `shortText`: 24 characters pass (5 units: ja-fix p26 unit 2, ja-fix p47 unit 0, es-120 p1 unit 8), 25 fail (5 units: ja-fix p10 unit 11, ja-fix p39 unit 5, es-120 p2 unit 25). User, set `air` (short text in tall boxes, 0.06 current against 0.04,
 * 16 pairs): after 2+2, before 2+1, either 9 (ja-fix p7 unit 9 and p68 unit 2 went the lower value's way, ja-b2 p18 unit 0 and ja-fix p24 unit 0 the current one's). No test fails at ±10% / ±1.
 */
const TALL_AIR = { long: 0.04, short: 0.06, shortText: 24 };
/**
 * The share of the room's height a long-dialogue or tall unit may take: `limit` at every size but the fill size (20% breathing room), `fill` at the fill size. Mutation (phase-4 code): `limit` -10% (0.72) changes 13+3/21+29 pages (27 parts, size ≤21%), +10% (0.88) 10+1 (15 parts), off 12+3 (24 parts); `fill` -10% (0.846) 8+13 (38 parts, ≤21%),
 * +5% (0.987) 3+3 (9 parts). User, sets fill75 and fill80air ('a bit smaller with more margin in tall bubbles', 25 pairs: after 0+1, before 7+2, either 15): the current values won. Test: "each utterance is lettered in the room it measured on its own, not in a cut of the balloon between the box centres" fails at `fill` +5%; none for `limit`.
 */
const TALL_HEIGHT = { limit: 0.8, fill: 0.94 };
/**
 * How far a part of a balloon (a lobe, or one utterance of several) may sit off the middle of its usable height, a share of it, to find where its size fits (a pinched corner); a single tall unit uses `REACH`. A size, no pass or fail (0.3.8 406b4ec; 'Again…' ja-fix p12 slides 13 px below its source). Mutation (phase-4 code, 17 pages: 15 ja-fix, 2 validation): -10% (0.135) changes
 * 12+0 pages (21 parts, size ≤31%), +10% (0.165) 11+1 (15 parts), off 12+1 (29 parts). User -10%: after 1+1, before 0+1; +10%: after 2+1, before 0 (ja-fix p8 unit 2 was 'after better' at both: a unit that flips at either step; p11 'after better' and p10 'after preferred' at +10%): the higher value won all three pairs (a candidate, all on ja-fix, not moved).
 * No test fails at ±10%.
 */
const REACH_SHARED = 0.15;
/**
 * The factor from the source's glyph size read off the OCR text box (`letteringEm`) to the English size it maps to, for a tall or shared CJK unit (`orig`: decides fill against whitespace with `FILL_SMALL`). Mutation (phase-4 code): -10% changes 1+1/21+13 pages (3 parts), +10% 1+0 (1 part). Test: "a lone word whose source lettering is small stays near
 * that size, however much room its bubble has" fails at +10%. No pair.
 */
const BOX_EM = 1.4;
/**
 * A short text in a roomy bubble stops at this times its source lettering: past that it is a poster, not a fill (the ceiling alone allowed 82 px; ja-b2 p18 168.5 px is a poster-size line). Used for the fill size and for the size of a unit that is not filling. Mutation (phase-4 code): fill -10% (1.17) changes 0+13/21+29 pages (53 parts, size ≤21%), +10% (1.43)
 * 0+9 (25 parts), off 0+9 (25 parts): validation pages only (Spanish, Korean, ja-b2); not filling: ±10% and off change the one ja-fix page that evaluates it. User fill -10%: after 0+3 (korean-116 p2, es-120 p2 and p1: the lower value preferred in all three, a tie-breaker on validation pages, so not moved);
 * +10%: before 0+1, either 2. Test: "a lone word whose source lettering is small stays near that size, however much room its bubble has" fails at +10% of the not-filling use; none for the fill use.
 */
const POSTER = 1.3;
/**
 * A unit that is not filling is raised toward its source's size only where the source is this much over what fits (`up`). Never in band: ±10% and off change no page of the 5 that evaluate it, and no test fails with it off (a never-fired rule kept as inherited, 0.3.12 75eaa5e, not deleted on this evidence).
 */
const UP_OVER = 1.02;
/**
 * The step of the shrink loops, 8% at a time: parts of one balloon that come nearer than `PART_GAP` shrink together (the last step lands on the readable minimum), and a block that overprints an earlier one shrinks (never under the readable minimum). Mutation (phase-4 code): parts -10% (0.828) changes 4+0/6+0 pages (10 parts, size ≤25%),
 * +5% (0.966) 1+0 (4 parts); overprint -10% 1+1/1+1 pages (2 parts), +5% 1+1 (2 parts). Test: "an overprint is resolved by shrinking the later block; one that cannot clear stops at the readable minimum" fails at overprint +5%. No pair.
 */
const SHRINK = 0.92;
/**
 * Most moves or shrinks tried on one block that overprints an earlier one (the 16 tries of 0.3.9 8772888). A count: ±1 change no page of 50, off (none tried) 1+1 (2 parts, size ≤9%). No test, no pair.
 */
const CLASH_TRIES = 16;
/**
 * Where a bubble has no measured interior the outline is only a guess: the overflow of a narrow tall unit stops at the air plus this share of the page's width (with an interior it is `OUTLINE`). Mutation of the shared 1% of the phase-4 pass (`ts.overflow.page`): -10% 1+3/21+8 pages (4 parts), +10% 0+1 (1 part), off 19+8 (101 parts). No test, no pair.
 */
const OUTLINE_GUESS = 0.01;
const SIZE_EPS = 0.01; // not tuned: float tolerance of a size comparison (±10% change no page of 50)
/**
 * The lettering of every unit of a page. A unit is one balloon (see `Unit`): its English is one block in its whole room, or, where
 * the pipeline cut the balloon (a peanut, a pinched or stepped one), one part per lobe, each laid out in its own room (a unit's lines
 * can never meet another's). Of several utterances of a balloon without lobes (`Unit.rooms`) a part per utterance is made, each in its
 * part of the room, and the balloon stays one block only where the parts cannot all reach the readable minimum
 * without their lines coming nearer than `PART_GAP` (see `chosen`; the plans made for that are the ones used). The parts of one balloon share a size
 * (`sharedSizes`). The parts come after the units in `own`; `home` is the unit they belong to.
 */
function layOut(units: Unit[], W: number, H: number, id: FontId): Placed[] {
  const m = metrics(id), min = Math.max(MIN_SIZE.px, W * MIN_SIZE.share), ceil = W * CEIL;
  const heights = units.flatMap((u) => u.glyphH && /\p{L}/u.test(u.en) ? [u.glyphH] : []).sort((a, b) => a - b);
  const medianGlyph = heights[(heights.length - 1) >> 1] ?? 0;
  const floor = Math.min(W * FLOOR.max, Math.max(W * FLOOR.min, medianGlyph * FLOOR.glyph));
  // Scanlation convention (Blambot's lettering guide: no hyphens in balloons) and the user's judgement (blind pairs, 2026-10-27/28): a word is cut only
  // where no stack of whole words reaches `WHOLE_FROM` times the readable minimum (typeset.ts `largest`).
  const biggest = (at: (size: number) => Layout | null, min: number, max: number) => largest(at, min, max, true);
  // The size rules for one unit lettered as one block in its room; `shared`: one of the parts of a balloon (lobes of a peanut, or an
  // utterance each), `others`: the other units of the page.
  type Plan = { u: Unit; region: Region; fit: Layout; base: Region | undefined; reach: number; at: (r: Region, fill?: boolean) => (s: number) => Layout | null; fill: number | undefined; up: number; orig: number; stroke: boolean; narrowDialogue: boolean; shared: boolean };
  const plan = (u: Unit, shared: boolean, others: Unit[], lettered = true): Plan => { // `lettered`: `u.text` is the lettering of one utterance (not the union of a balloon's several)
    let text = u.en;
    const sourceLines = u.src.split("\n").filter((l) => l.trim());
    const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(u.src);
    let region = regionOf(u, W, H);
    // A tall narrow bubble lettered in vertical CJK: its "glyph height" is a column's width or a fragment (6 to 149 px
    // measured on one page), no basis for a size, and the horizontal English takes the whole interior (the official
    // releases fill ~70% of its width). Size it from the interior alone. 2.6: the middle of the gap between the nearest room not
    // tall (2.46, ja-fix p12 "Wai—!!") and the nearest tall one (2.69, ja-fix p11), 5% from either; 299 CJK units on 50 pages.
    const tall = cjk && !u.chat && region.bottom - region.top > TALL * region.half(region.cy - 1, region.cy + 1);
    // A unit lettered much larger than the page's usual (a shout in big type, a title) is sized from its own glyphs: its ceiling
    // grows with them (`top`, up to 1.5 times the page's) and it gets less breathing room, instead of being held to the quiet bubbles' size
    // (a 457 px title of es-121 p1 was held to the page ceiling, 82 px, in a room 950 px wide).
    const loud = !tall && u.glyphH && medianGlyph ? clamp(u.glyphH / medianGlyph / LOUD.from, 1, LOUD.max) : 1;
    const top = shared ? ceil : u.glyphH && !cjk && /\p{Script=Latin}/u.test(u.src) ? Math.min(ceil * loud, Math.max(ceil, u.glyphH * LOUD.latin)) : ceil * loud; // a Latin source: a Japanese or Chinese line with an acronym, a name or a trailing 'w' keeps the page ceiling's growth
    // scanlators set English about as tall as the source: a line's ink height (glyphH) is the em for CJK but only the
    // capital height (~0.7 em, set in capitals) for Spanish, so the Latin source gets the larger factor. Tiny readings
    // (furigana, one-glyph lines) get a floor so they don't shrink the text to a speck.
    const cap = tall || shared ? ceil : u.glyphH && /\p{L}/u.test(u.en) ? clamp(u.glyphH * (/\p{Script=Latin}/u.test(u.src) ? CAP.latin : CAP.cjk), floor, top) : W * CAP.other;
    const longDialogue = isBubble(u.kind) && !u.chat && text.split(/\s+/).length >= LONG_WORDS;
    // Short phrases and existing name/honorific compounds need the same readable stack as long dialogue.
    // A lone exclamation still follows the page size, rather than filling a tall balloon.
    const narrowDialogue = (tall || shared) && (text.trim().split(/\s+/).length > 1 || /\p{L}{2}-\p{L}{2}/u.test(text)); // not tuned: one word is not a stack, a compound has two letters each side of its hyphen (±1: 1 ja-fix page / none)
    if (loud > LOUD.air) region = regionOf(u, W, H, LOUD.airShare);
    // width is all these have: a long text in one gets the least air (4%, the 6 px floor decides), a short one 6%; a short
    // text in a narrow bubble (under ~85 px: its few short lines never get near the outline) keeps 4.5% of the width instead
    // of the floor, as a column's whole width is what it has
    else if (tall || shared) region = regionOf(u, W, H, longDialogue ? TALL_AIR.long : TALL_AIR.short, text.length <= TALL_AIR.shortText);
    // A tall bubble under NARROW_W of the page's width (median interior row) is too narrow for English at the size the page
    // is lettered in: its longest word sets the size and the height goes unused. The block may run wider than the interior,
    // by up to a quarter of the interior's width on each side, as far as the outline's outer edge (the air plus `OUTLINE` of the page; 1% where no
    // interior was measured and the outline is only a guess) and never past a neighbouring unit's box (the smaller room of its two sides, so a side with an outline keeps its margin) or the page's edge (a balloon the edge cuts has no outline there: that side alone keeps the air, and the block's centre moves to the free side, `widen`). So is a tall unit with neither a measured interior nor a validated container (free text over art, an
    // oval whose outline was not found): its area is only the source's column, and no outline stands in the way of a wider block.
    const rows = u.interior?.spans.map(([l, r]) => r - l).filter((w) => w > 0).sort((a, b) => a - b);
    const room = rows?.length ? rows[rows.length >> 1]! : 2 * region.half(region.cy - 1, region.cy + 1); // not tuned: 2 x half is the room's width
    // Lettering that stood wider than that room (a shout drawn over the art beside its strip of paper) shows that nothing held it there: the English may run as far past the interior as the lettering did. A part of a balloon (a lobe, an utterance) and the one block of several utterances have no lettering of their own: their text box is the whole balloon's.
    const overhang = lettered && !shared && !u.parts && u.text ? (u.text.x2 - u.text.x1 - room) / 2 : 0;
    if (tall && !u.chat && ((!u.interior && !u.contained) || room < NARROW_W * W || overhang > 0)) {
      const w0 = 2 * region.half(region.cy - 1, region.cy + 1), gap = (dir: number) => others.reduce((g, o) => !(o.box.y1 < region.bottom && o.box.y2 > region.top) ? g : dir > 0 && o.box.x1 >= region.cx ? Math.min(g, o.box.x1 - region.cx - w0 / 2) : dir < 0 && o.box.x2 <= region.cx ? Math.min(g, region.cx - w0 / 2 - o.box.x2) : g, Infinity);
      region = widen(region, overflowBy(w0, region.air ?? 0, (u.interior ? OUTLINE : OUTLINE_GUESS) * W, gap(-1), gap(1), overhang), W);
    }
    if (!u.chat) text = englishBreaks(text); // a last resort: `layoutAt` breaks a word only where no stack of whole words fits
    // `fill`: the block may take 94% of the region's height instead of the usual whitespace (see "Size rule" below)
    const at = (r: Region, fill = false) => (s: number) => {
      const pad = effectShare(u) * s, room = r.bottom - r.top;
      // Limit the available height before breaking lines: rejecting the preferred stack afterward can discard a
      // perfectly fitting, shorter stack at the same size. Tall captions keep the same 20% breathing room as dialogue.
      const limit = longDialogue || tall ? room * (fill ? TALL_HEIGHT.fill : TALL_HEIGHT.limit) : room;
      const inkRegion: Region = { ...r, top: Math.max(r.top + pad, r.cy - limit / 2), bottom: Math.min(r.bottom - pad, r.cy + limit / 2), half: (a, b) => Math.max(0, r.half(a - pad, b + pad) - pad) };
      return u.chat ? layoutChat(text, m, inkRegion, s) : layoutAt(text, m, inkRegion, s);
    };
    let fit = biggest(at(region), min, Math.max(min, cap)), base: Region | undefined, reach = 0;
    // A part of a balloon (a lobe, or one utterance of several) is centred like a long tall dialogue: its cut is slanted, which pulls its centroid off its midline.
    if (narrowDialogue || shared || tall) {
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
        const q = rectRegion(b.x1 + 2, b.y1 + 2, b.x2 - 2, b.y2 - 2), f = biggest(at(q), min, Math.max(min, cap)); // not tuned: the erased box less 2 px (never reached on the suite)
        if (f) { region = q; fit = f; }
      }
    }
    if (!fit) {
      const tinyAt = (q: Region) => largest(at(q), 0.1, min); // not tuned: any positive size under the minimum will do. Impossible at readable size: keep all text inside the region, the largest layout that fits (a cut where it is bigger: no whole-word layout is readable either)
      // a tall or shared unit is centred in the room it has even then (`centred` above found no readable fit, so the block stayed on the interior's centroid, off its midline)
      const c = narrowDialogue || shared || tall ? centred(region, tinyAt, reach) : null, tiny = c ? c.fit : tinyAt(region);
      if (c) region = c.region;
      if (!tiny && u.chat) return plan({ ...u, chat: false }, shared, others, lettered); // rows that no band of the balloon holds (rows are only a list's or a chat's look): lettered as prose
      fit = tiny!;
    }
    // Size rule (typeset.ts `fillSize`): a unit fills its bubble by default, at 95% of the largest size that fits the whole region (edge
    // margins as laid out). Only lettering that is clearly small for its bubble keeps the whitespace it had: the unit's own size above,
    // raised toward the source's size where that fits (`up`). The source's size: the lettering's own glyph height, or for vertical lettering
    // (no usable glyph height) the OCR text box (typeset.ts `letteringEm`).
    const orig = tall || shared ? (u.text && cjk ? clamp(letteringEm(u.text, sourceLines) * BOX_EM, min, ceil) : 0) : cap;
    // A short text in a roomy bubble stops at 1.3 times the source lettering: past that it is a poster, not a fill (the ceiling alone allowed 82 px)
    const full = u.chat ? fit.size : Math.max(biggest(at(region, true), min, Math.max(min, top))?.size ?? 0, fit.size);
    const filled = u.chat ? undefined : fillSize(full, orig);
    // the 5% under the layout's limit never takes a unit that reads at the minimum below it (whole words win down to the minimum, so a
    // unit just above it must not end just under it)
    const fill = filled && Math.min(Math.max(filled, Math.min(min, full)), Math.max(POSTER * orig, fit.size));
    const up = !u.chat && !filled && orig > fit.size * UP_OVER ? biggest(at(region, true), min, Math.max(min, orig))?.size ?? 0 : 0;
    return { u, region, fit, base, reach, at, fill, up, orig, stroke: !!u.stroke, narrowDialogue, shared };
  };
  type Item = Plan & { scale?: number };
  const known = new Map<Unit, Item>(), planned = new Map<object, Item>(), group = new Map<number, number[]>();
  const place = (its: Item[], i: number, together?: number[]): Placed => {
    const { u, region: found, base, reach, fit, at: atIn, stroke, narrowDialogue } = its[i]!;
    // The parts of a balloon share a size (typeset.ts `sharedSizes`). A unit that is not filling is kept to 1.3 times its source's size.
    const members = together ?? (u.spread ? group.get(i) ?? [i] : [i]); // the parts of one balloon (`together`: those `chosen` is still lettering) and one utterance spread over lobes share a size
    const size = (its[i]!.scale ?? 1) * sharedSizes(members.map((j) => { const o = its[j]!; return o.fill ?? Math.max(o.up, o.narrowDialogue || o.shared ? o.fit.size : Math.min(o.fit.size, POSTER * (o.orig || Infinity))); }))[members.indexOf(i)]!;
    // A lobe of a shared balloon may sit up to 15% of its height off the middle, wherever its largest size fits (a pinched
    // corner). The lobes share a size, usually below that one, and at it the middle often fits in whole words: centre the
    // block again for that size where it does.
    const whole = (q: Region) => { const l = atIn(q)(size); return l && !l.cut ? l : null; };
    const middle = base && size < fit.size - SIZE_EPS ? centred(base, whole, reach) : null, region = middle?.region ?? found;
    const at = atIn(region, size > fit.size + SIZE_EPS);
    // Readability wins over prettier, smaller stacks in narrow dialogue; the interior still bounds every line.
    const lay = u.chat ? fit : narrowDialogue ? (Math.abs(size - fit.size) < SIZE_EPS ? fit : at(size) ?? fit) : settle(at, size) ?? fit;
    return { u, lay, cx: u.chat ? region.cx - lay.edge! : region.cx, cy: region.cy, bottom: region.bottom, stroke, at };
  };
  // each line of a block as a rectangle, outline and glow included (lines are centred; a layout without line widths, a chat's, is one rectangle)
  const lines = (p: Placed) => p.lay.lines.map((_, k) => {
    const pad = effectShare(p.u) * p.lay.size, lh = p.lay.h / p.lay.lines.length, w = p.lay.ws?.[k] ?? p.lay.w, y = p.cy - p.lay.h / 2 + k * lh;
    return [p.cx - w / 2 - pad, y - pad, p.cx + w / 2 + pad, y + lh + pad] as const;
  });
  const rect = (p: Placed) => {
    const pad = effectShare(p.u) * p.lay.size, x = p.u.chat ? p.cx : p.cx - p.lay.w / 2;
    return [x - pad, p.cy - p.lay.h / 2 - pad, x + p.lay.w + pad, p.cy + p.lay.h / 2 + pad] as const;
  };
  // Several utterances in one balloon (`Unit.rooms`): one part each (the user's choice, "parts, unless they clash"), each in the room the pipeline flooded
  // from its own lettering (cut apart from its siblings' where they overlap), lettered like a lobe of a peanut (`plan` with `shared`: the size of its own
  // source, `Unit.rooms[].src`), all at one size (`sharedSizes`). Parts whose lines come nearer than `PART_GAP` shrink together; one merged block where
  // a part would fall under the readable minimum doing so.
  const chosen = units.map((u): Unit => {
    if (!u.rooms) return u;
    const { rooms, ...block } = u, rest = units.filter((o) => o !== u);
    const parts = rooms.map((p) => plan({ ...block, en: p.en, interior: p.room, text: p.box, src: p.src, spread: true }, true, rest)), all = parts.map((_, j) => j);
    const letter = (scale: number) => { const its = parts.map((p): Item => ({ ...p, scale })), laid = its.map((_, k) => place(its, k, all)); return { its, laid, boxes: laid.map(lines) }; };
    const clear = ({ laid, boxes }: ReturnType<typeof letter>) => laid.every((q) => q.lay.size >= min) && laid.every((q, i) => laid.every((r, j) => j <= i || boxes[i]!.every((a) => boxes[j]!.every((b) => Math.hypot(Math.max(0, a[0] - b[2], b[0] - a[2]), Math.max(0, a[1] - b[3], b[1] - a[3])) >= PART_GAP * Math.max(q.lay.size, r.lay.size)))));
    // Parts that come nearer than `PART_GAP` shrink together, 8% at a time as overprinting blocks do (see below), the last step landing on the readable minimum.
    let best = letter(1), scale = 1, ok = clear(best);
    while (!ok) {
      const floor = min / (Math.min(...best.laid.map((q) => q.lay.size)) / scale); // the scale at which the smallest part is at the readable minimum
      if (scale <= floor) break;
      best = letter((scale = Math.max(scale * SHRINK, floor)));
      ok = clear(best);
    }
    // The balloon is one block where its parts cannot clear each other at the readable minimum, or where the block would be `BLOCK_OVER` times bigger than its tightest part (`tightest`: a fragment in a sliver of paper is none).
    const one = plan(block, false, rest, false);
    if (ok && place([one], 0).lay.size < BLOCK_OVER * tightest(best.laid.map((q) => q.lay.size))) {
      const list = rooms.map((p) => ({ en: p.en, room: p.room }));
      list.forEach((p, k) => planned.set(p, best.its[k]!));
      return { ...block, parts: list, spread: true };
    }
    known.set(block, one);
    return block;
  });
  const own = chosen.slice(), count = chosen.length, home: number[] = [];
  chosen.forEach((u, i) => {
    if (!u.parts) return;
    const members = [i];
    u.parts.forEach((p, k) => {
      const part: Unit = { ...u, en: p.en, interior: p.room };
      if (planned.has(p)) known.set(part, planned.get(p)!);
      if (k) { members.push(own.length); home.push(i); own.push(part); } else own[i] = part;
    });
    for (const j of members) group.set(j, members);
  });
  const items = own.map((u, i) => known.get(u) ?? plan(u, !!u.spread && group.has(i), own.filter((_, j) => j !== i)));
  const placed = items.map((_, i) => place(items, i));
  // cramped pages: a block never overprints an earlier one. Free text on an open surface (prose, narration) slides down
  // past it while it stays in its area, the way English runs longer than the Japanese it replaces; otherwise the later
  // block shrinks.
  const clash = (a: Placed, b: Placed) => { const r = rect(a), s = rect(b); return r[0] < s[2] && s[0] < r[2] && r[1] < s[3] && s[1] < r[3]; };
  for (let i = 0; i < placed.length; i++) {
    const p = placed[i]!;
    for (let n = 0, other: Placed | undefined; n < CLASH_TRIES && !p.u.chat && (other = placed.slice(0, i).find((o, j) => !group.get(i)?.includes(j) && clash(p, o))); n++) { // parts of one balloon are disjoint
      const dy = rect(other!)[3] - rect(p)[1];
      if (!isBubble(p.u.kind) && p.cy + dy + p.lay.h / 2 <= p.bottom) p.cy += dy; // not tuned: half the block's height
      else { // 8% smaller, never under the readable minimum (which itself is tried before stopping)
        const to = Math.max(min, p.lay.size * SHRINK), smaller = to < p.lay.size ? p.at(to) : null;
        if (!smaller) break;
        p.lay = smaller;
      }
    }
  }
  for (const [k, h] of home.entries()) (placed[h]!.more ??= []).push(placed[count + k]!);
  return placed.slice(0, count);
}

// The outline of text over art: a ring of hard (unblurred) shadows. -webkit-text-stroke with paint-order ate into the
// glyphs in Firefox; shadows leave the fill untouched and look the same everywhere. A thick ring (from 0.08 em) has 24
// directions plus a second ring at half the radius: the offset copies of thin strokes would otherwise leave scallops.
const ring = (color: string, width: number) => {
  const round = (r: number, n: number) => Array.from({ length: n }, (_, i) => `${(r * Math.cos((2 * Math.PI * i) / n)).toFixed(4)}em ${(r * Math.sin((2 * Math.PI * i) / n)).toFixed(4)}em ${color}`);
  return (width < 0.08 ? round(width, 16) : [...round(width, 24), ...round(width / 2, 12)]).join(","); // not tuned: sizes of a rendering (a ring thicker than 0.08 em has 24 directions plus a half-radius ring: thin ones would scallop)
};
// per image overlay: `units` are all of the image's units in page order and `placed` their lettering, laid out together (so a
// first view matches a cache replay); `erase`: each unit's decoded erase patch once known (null: it has none, the original stays);
// `patched`: the patches in the layer. A unit appears with its erase, never before.
type Layer = { units: Unit[]; W: number; H: number; placed: Placed[]; erase: Map<number, string | null>; patched: Map<number, HTMLDivElement> };
const layerUnits = new WeakMap<HTMLDivElement, Layer>();
function textEl({ u, lay, cx, cy, stroke }: Placed, W: number, H: number) {
  const el = document.createElement("div");
  el.className = `tl-text${u.chat ? " tl-chat" : ""}`;
  el.textContent = lay.lines.join("\n");
  el.style.left = pct(cx, W);
  el.style.top = pct(cy, H);
  el.style.setProperty("--s", String(lay.size));
  // inline !important: dark-mode extensions (Dark Reader) override inline colours with their own !important rules
  el.style.setProperty("color", `rgb(${u.fg})`, "important");
  // ...and pin the glyph fill to it: Dark Reader's own rule for an inline `color: rgb(0, 0, 0) !important` sets -webkit-text-fill-color to its light text colour, which left black lettering hollow inside its dark stroke.
  el.style.setProperty("-webkit-text-fill-color", "currentcolor", "important");
  // Foreground thickening can swallow a thin measured outline, especially a pale rim around coloured lettering.
  if (u.style?.outline) el.style.setProperty("-webkit-text-stroke", "0", "important");
  const shadows: string[] = [];
  if (u.style?.outline) shadows.push(ring(`rgb(${u.style.outline.color})`, outlineEm(u)));
  else if (stroke && !u.style?.glow) shadows.push(ring(`rgb(${ringColour(u.bg, u.fg)})`, BG_RING));
  if (u.style?.glow) {
    const g = u.style.glow, radius = g.radius / sourceEm(u);
    // The measured glow is a profile from the lettering's edge (a plateau of `strength`, then a gaussian tail of radius 2σ). A blur of the lettering itself keeps only about a third of the strength at the edge of thin strokes, so the glow is drawn
    // as the lettering shifted outward by half the radius in 12 directions (a grown copy), each blurred by half the radius at half the strength, under the plain blur: edge opacity near `strength`, the tail unchanged. Sizes of a rendering, no pass/fail.
    const grown = radius * 0.5; // not tuned: sizes of a rendering, the grown copy is half the glow's radius, 12 directions
    for (let i = 0; i < 12; i++) shadows.push(`${(grown * Math.cos((2 * Math.PI * i) / 12)).toFixed(4)}em ${(grown * Math.sin((2 * Math.PI * i) / 12)).toFixed(4)}em ${grown}em rgba(${g.color},${g.strength / 2})`);
    shadows.push(`0 0 ${radius}em rgba(${g.color},${g.strength})`);
  }
  if (shadows.length) el.style.setProperty("text-shadow", shadows.join(","), "important");
  return el;
}
/** Puts up what `s.erase` now lets show of `units`: the erase patches (below all text, lettering of earlier batches included) and then the lettering. */
function reveal(layer: HTMLDivElement, s: Layer, units: Iterable<number>) {
  const erased = [...units].filter((i) => s.erase.get(i)), firstText = layer.querySelector(".tl-text");
  for (const i of erased) {
    if (s.patched.has(i)) continue;
    const { x1, y1, x2, y2 } = s.units[i]!.box, patch = document.createElement("div");
    patch.className = "tl-patch";
    Object.assign(patch.style, { left: pct(x1, s.W), top: pct(y1, s.H), width: pct(x2 - x1, s.W), height: pct(y2 - y1, s.H), backgroundImage: `url("${s.erase.get(i)}")` });
    layer.insertBefore(patch, firstText);
    s.patched.set(i, patch);
  }
  for (const i of erased) for (const p of [s.placed[i]!, ...(s.placed[i]!.more ?? [])]) layer.append(textEl(p, s.W, s.H));
}
/** Letter every unit afresh (a font change): the page's sizing is chosen again from all of them. */
function lettering(layer: HTMLDivElement) {
  const s = layerUnits.get(layer)!;
  layer.querySelectorAll(".tl-text").forEach((e) => e.remove());
  s.placed = layOut(s.units, s.W, s.H, font);
  reveal(layer, s, s.placed.keys());
}
/** The next part of a tall strip: its units join the layer's (in page order), and the page is lettered afresh from all of them, as for a font change. Units already up keep their erase and are not taken down. */
function addUnits(layer: HTMLDivElement, more: Unit[]) {
  const s = layerUnits.get(layer)!;
  s.units = [...s.units, ...more];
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
  }
}
const resized = new ResizeObserver(place);

/** The overlay of an image with all its units laid out together and none shown yet (see `show`). */
function newLayer(img: PageEl, units: Unit[]): HTMLDivElement {
  layers.get(img)?.remove();
  const layer = document.createElement("div"), W = widthOf(img), H = heightOf(img);
  layer.className = `tl-layer${auto && !paused && !original ? "" : " tl-hidden"}`;
  // The lettering is DOM text in the page: a browser translating the page from the comic's language rewrote the English word by word after it was laid out
  // ("Let's hurry once we get there." became "LET'S AND HURRY GET THERE."). translate="no" keeps page translators off it.
  layer.translate = false;
  layer.lang = "en";
  styleFont(layer);
  layerUnits.set(layer, { units, W, H, placed: layOut(units, W, H, font), erase: new Map(), patched: new Map() });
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
async function show(layer: HTMLDivElement, units: [index: number, patch: string | undefined][]): Promise<boolean> {
  units = await Promise.all(units.map(async ([i, url]): Promise<[number, string | undefined]> => [i, url ? await decoded(url) : undefined]));
  const s = layerUnits.get(layer)!;
  for (const [i, url] of units) s.erase.set(i, url ?? null);
  reveal(layer, s, units.flatMap(([i, url]) => (url ? [i] : [])));
  return units.some(([, url]) => !url);
}
/** Pending lettering follows the same erase-before-English rule as the initial batch. `part`: which part of a tall page (strip `job`) they belong to (its patches come before the others'). `with_`: units ready before, shown together with these. */
async function showInpainted(activePage: string, layer: HTMLDivElement, pending: number[], key: string, part?: number, job?: number, with_: [number, string | undefined][] = []): Promise<boolean> {
  const { patches } = (await browser.runtime.sendMessage({ type: "patches", key, ...(part !== undefined && { part, job }) })) as PatchReply;
  if (currentPage !== activePage) return false;
  return show(layer, [...with_, ...pending.map((i): [number, string | undefined] => [i, patches[i] ?? undefined])]);
}

// --- pixel sources: a <canvas>, or an <img> showing a blob:/data: URL. The background has nothing to fetch for them: the page is encoded to a PNG here and
// sent along, and its id is its size and a hash of those bytes (a reload gives the same page a new blob URL, but the same id: a cache hit).
// A canvas is never given a context by us (that could block the viewer's own later getContext): its pixels leave through toBlob/toDataURL, which
// this script may call on a canvas the page tainted, while drawing it onto a copy and reading the copy back (getImageData) is refused.
type Pixel = { sig: string; id: string; png?: ArrayBuffer; at: number };
const seen = new WeakMap<PageEl, Pixel>();
const thumb = document.createElement("canvas");
thumb.width = 64; thumb.height = 96;
const blankThumb = thumb.toDataURL();
/** The whole page as PNG bytes. */
async function pngOf(el: PageEl): Promise<ArrayBuffer | undefined> {
  try {
    let from = el as HTMLCanvasElement;
    if (!isCanvas(el)) {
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
  if (!isCanvas(el)) return el.complete && el.naturalWidth ? el.currentSrc || el.src : "";
  if (!el.width || !el.height) return "";
  try {
    const cx = thumb.getContext("2d")!;
    cx.clearRect(0, 0, thumb.width, thumb.height);
    cx.drawImage(el, 0, 0, thumb.width, thumb.height);
    const url = thumb.toDataURL();
    return url === blankThumb ? "" : `${el.width}x${el.height}:${url}`;
  } catch { return ""; }
}
/**
 * The id of a pixel source, "" while it has nothing to translate or is still being encoded (the encoding finishes within a few tens of ms and nudges the
 * tick). The signature is checked at most every 400 ms; the page is encoded again only when it changed, and a changed page has no id until then.
 */
function pixelSrc(el: PageEl): string {
  const known = seen.get(el), now = performance.now();
  if (known && now - known.at < 400) return known.id; // not tuned: the interval of the pixel-source recheck, reader plumbing with no pass or fail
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
 * Look-ahead shown in the pill. Ahead = a long strip's reading-sized images below the screen (the next one, and those within the 8 screens translated ahead; ready = done: every part of a tall strip is up;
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
  const w = widthOf(el);
  if (!wide(el) || (w && w < PAGE_W)) return false; // cheap checks first: a canvas is read only once it is page-sized
  const src = srcOf(el);
  return /^(?:https?:|px:)/.test(src) && !small.has(src);
}
const onScreen = ({ left, top, right, bottom }: Box) => right > 0 && left < document.documentElement.clientWidth && bottom > 0 && top < innerHeight;
const pagesOnPage = () => [...document.querySelectorAll<PageEl>("img, canvas")].filter(pageSized).map((el) => ({ el, box: el.getBoundingClientRect() }));
/** The pages not yet reached: below the screen, or past its side in the reading direction (left, in a right-to-left viewer; see pagesAhead): the next one however far it starts (a webtoon page is a strip of ~10 screens), the others within ~8 screens (translation takes 6–17 s per image: that keeps it in front of normal reading without chasing the far end), at most `lookahead` of them, nearest first. */
function readingAhead(pages = pagesOnPage()) {
  return pagesAhead(pages.filter((p) => state.get(p.el) !== "error"), { width: document.documentElement.clientWidth, height: innerHeight }, lookahead);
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
  void browser.runtime.sendMessage({ type: "abandon", src: flight.src }).catch(() => undefined);
  paint();
}
async function work(img: PageEl, again = false) {
  const page = location.href, activePage = currentPage, activeErrorKey = errorKey, src = srcOf(img);
  const png = src.startsWith("px:") ? seen.get(img)?.png : undefined; // set together with the id
  if (src.startsWith("px:") && !png) return;
  const flight = { src }, stale = () => currentPage !== activePage || working.get(img) !== flight || srcOf(img) !== src; // a placeholder on screen: this reply is not for it
  sources.set(img, src);
  working.set(img, flight);
  state.set(img, "working");
  if (!isCanvas(img)) img.loading = "eager"; // Browser lazy loading must not leave queued translation waiting for an image forever.
  let later = false, redoOpen = again;
  const endRedo = (ok: boolean) => { if (redoOpen) { redoOpen = false; settleRedo(ok); } };
  paint();
  try {
    const ready = (async () => {
      if (!isCanvas(img) && !img.complete) {
        const loaded = Promise.withResolvers<void>();
        img.addEventListener("load", () => loaded.resolve(), { once: true });
        img.addEventListener("error", () => loaded.reject(unreadable), { once: true });
        await loaded.promise;
      }
      if (!widthOf(img)) throw unreadable;
      await fontReady();
    })();
    void ready.catch(() => undefined); // a translation error need not wait for image readiness
    const translation = browser.runtime.sendMessage({ type: "translate", src, page, ...(png && { pixels: { png } }), ...(again && { again: true as const }) });
    if (!candidates().length) void pretranslateReader();
    const r = (await translation) as TranslateReply;
    if (stale()) return;
    if ("error" in r) {
      state.set(img, "error");
      if (r.image) { console.warn(`[translator] skipped unreadable image ${src}: ${r.error}`); return; }
      lastError = r.error;
      await browser.storage.local.set({ [activeErrorKey]: r.error });
      return;
    }
    await ready;
    if (stale()) return;
    // The overlay starts with the first part's units. The later parts of a tall strip (`more`) are asked for one at a time and join it: the page is lettered afresh from all units so far,
    // each part shows as it comes, and the page is done (counted, `layer.dataset.done`) only after the last part. A unit is never up without its erase. A page of one part appears whole:
    // text over art waits for its inpainting and the rest waits with it (bubbles appearing one batch at a time read as slow).
    let layer!: HTMLDivElement, failed = false, held = 0;
    const inpainting: Promise<boolean>[] = []; // one per part with text over art: true = something could not be erased safely
    for (let part = 0, units = r.units, more = r.more === true; ; part++) {
      respell(units); // spellings fixed in the glossary panel this visit also reach pages that were translated or cached before
      if (part) addUnits(layer, units); else layer = newLayer(img, units);
      const now: [number, string | undefined][] = [], pending: number[] = [];
      for (const [i, u] of units.entries()) if (u.pending) pending.push(held + i); else now.push([held + i, u.patch]);
      if (!part && !more && pending.length) inpainting.push(showInpainted(activePage, layer, pending, r.key, undefined, undefined, now).catch(async (e) => { console.error("[translator] inpainting failed:", e); await show(layer, now); return true; }));
      else {
        failed = (await show(layer, now)) || failed;
        if (pending.length) inpainting.push(showInpainted(activePage, layer, pending, r.key, r.more ? part : undefined, r.job).catch((e) => { console.error("[translator] inpainting failed:", e); return true; }));
      }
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
    }
    const finish = async (unsafe: boolean) => {
      if (currentPage !== activePage || layers.get(img) !== layer) return endRedo(false);
      // A bubble that could not be erased safely keeps its original lettering. That is local to this image: later pages
      // (often the same <img> on single-page readers, without a URL change) must keep translating.
      if (unsafe) { layer.dataset.error = "1"; console.warn(`[translator] kept original text in some bubbles of ${src}: no safe erase`); }
      state.set(img, "done");
      layer.dataset.done = "1";
      if (again) endRedo(true); else done++; // translated again: the page was counted the first time
      paint();
      tick();
      if (!lastError) await browser.storage.local.set({ [activeErrorKey]: "" });
    };
    later = inpainting.length > 0;
    if (later) void Promise.all(inpainting).then((unsafe) => finish(failed || unsafe.includes(true))).catch(console.error);
    else await finish(failed);
  } catch (e) {
    if (stale()) return;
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
const dropLayer = (img: PageEl) => { resized.unobserve(img); layers.get(img)!.remove(); layers.delete(img); };
/** The reader showed another page in the same <img> (or dropped it): its old English must go now, even while paused, and a translation still waiting its turn in the
 *  background is cancelled instead of delaying the new page. A swap to a known small placeholder keeps the job: the same src may come back. */
function sync() {
  for (const [img, { src }] of working) if (!img.isConnected || (src !== srcOf(img) && !small.has(srcOf(img)))) abandon(img);
  for (const img of layers.keys()) if (sources.get(img) !== srcOf(img) || !img.isConnected) {
    dropLayer(img);
    if (!img.isConnected) { state.delete(img); sources.delete(img); }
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
    lastError = ""; paused = pausedFor(key); original = false; done = 0; redo = "";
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
  if (!active()) return;
  // Pages translate in parallel in the background, with original-language context.
  for (const img of candidates().slice(0, Math.max(0, 4 - working.size))) void work(img);
  if (!candidates().length) { if (!working.size && done) void pretranslateReader(); else readAhead(); } // hidden pages need no fetch: look ahead while the visible page still works
  if (readerQueue.length) void sendUpcoming();
}
setInterval(tick, 1000);
// A reader flips pages by changing `src` or toggling display, and the next image arrives by `load`: react then, not on the next second.
// The old English leaves in the mutation's own frame; the rest (abandon, new work, look-ahead) runs from a coalesced tick.
let nudged = false;
const nudge = () => { if (!nudged) { nudged = true; setTimeout(() => { nudged = false; tick(); }, 50); } };
new MutationObserver((muts) => {
  const imgs = muts.some((m) => m.type === "childList" ? [...m.addedNodes].some((n) => n.nodeName === "IMG" || n.nodeName === "CANVAS" || (n as Element).querySelector?.("img, canvas")) : /^(?:img|canvas)$/.test((m.target as Element).localName));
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
  if (changes.allCaps) allCaps = changes.allCaps.newValue === true;
  if (changes.font || changes.userFonts || changes.allCaps) {
    if (changes.font) wanted = changes.font.newValue;
    font = fontOf(wanted);
    if (layers.size) void fontReady().then(() => { for (const layer of layers.values()) { styleFont(layer); lettering(layer); } });
  }
});
const initialPage = currentPage, initialKey = enabledKey;
void loadBar(initialKey);
browser.storage.local.get([initialKey, "font", "userFonts", "allCaps", "ahead", "editGlossary"]).then((s) => {
  if (currentPage === initialPage) {
    auto = s[initialKey] === true; paused = pausedFor(initialKey);
    if (auto) void browser.storage.local.set({ [errorKey]: "" });
    paint();
  }
  userFonts = userFontsOf(s.userFonts);
  allCaps = s.allCaps === true;
  wanted = s.font;
  font = fontOf(wanted);
  lookahead = aheadOf(s.ahead);
  glossaryOn = s.editGlossary === true;
  paint();
  tick();
});
