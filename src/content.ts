// Content script: translate reading-sized images near the viewport on enabled sites.
import "./ext";
import type { PatchReply, TranslateReply } from "./ext";
import type { Unit } from "./pipeline";
import { airFor, centred, ellipseRegion, englishBreaks, fillSize, largest, layoutAt, layoutChat, letteringEm, overflowBy, rectRegion, settle, sharedSizes, spanRegion, widen, type Layout, type Metrics, type Region } from "./typeset";
import { aheadOf, DEFAULTS, FACES, FONT_IDS, FONTS, fontSpec, isUserFont, siteKey, userFace, userFontsOf, userKey, type FontId, type UserFont } from "./settings";
import { fromBase64 } from "./fontfile";
import { aheadLabel, hiddenAhead, newOwner, nextReader, PAGE_MIN_WIDTH, pagesAhead, readerImage, readingOrder, sourceKind, type Box } from "./reader";
import { respellUnit, type Rename } from "./glossary";
import { pressGesture } from "./press";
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
.tl-bar button{border:0;border-radius:18px;padding:8px 12px;background:#222c;color:#fff;box-shadow:0 1px 4px #0006;font-variant-numeric:tabular-nums;-webkit-user-select:none;user-select:none;touch-action:manipulation}
.tl-bar button.tl-on{background:#fdb8ca;color:#4a1026}
${glossaryCss}`;

// Shown only after the popup enables this site. TL pauses this tab; Original hides existing overlays.
const bar = document.createElement("div");
bar.className = "tl-bar";
const autoBtn = document.createElement("button"), origBtn = document.createElement("button");
autoBtn.type = origBtn.type = "button";
origBtn.textContent = "Original";
// Spelling fixes saved from the glossary panel during this visit: applied at once to the text on screen (whole words, then every page is lettered afresh)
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
bar.append(glossary.button, origBtn, autoBtn);
function paint() {
  if (!auto || paused || document.hidden) stopReader();
  if (!auto) { bar.remove(); glossary.panel.remove(); } else if (!bar.isConnected) document.documentElement.append(style, bar, glossary.panel);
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
const pauseKey = (site: string) => `manhwa-translator-paused:${site}`;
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
const press = pressGesture(retranslate);
let touching = false;
autoBtn.addEventListener("pointerdown", (e) => { touching = e.pointerType === "touch"; if (e.button === 0) press.down(); });
for (const type of ["pointerup", "pointercancel", "pointerleave"]) autoBtn.addEventListener(type, press.cancel);
autoBtn.addEventListener("contextmenu", (e) => { e.preventDefault(); if (touching) press.fire(); });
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
  const b = u.box, a = u.area, cx = (b.x1 + b.x2) / 2, cy = (b.y1 + b.y2) / 2;
  const hw = Math.max((b.x2 - b.x1) / 2, Math.min(cx - a.x1, a.x2 - cx)), hh = Math.max((b.y2 - b.y1) / 2, Math.min(cy - a.y1, a.y2 - cy));
  return { cx, cy, hw: Math.min(hw, cx, W - cx), hh: Math.min(hh, cy, H - cy) };
}
function regionOf(u: Unit, W: number, H: number, airShare = 0.1, shortText = false): Region {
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
        if (i < spans.length && spans[i]![1] - spans[i]![0] > widest * 0.6) continue;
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
    const a = u.area, ax = (a.x2 - a.x1) * 0.04, ay = (a.y2 - a.y1) * 0.025;
    return rectRegion(Math.max(0, a.x1 + ax), Math.max(0, a.y1 + ay), Math.min(W, a.x2 - ax), Math.min(H, a.y2 - ay));
  }
  const { cx, cy, hw, hh } = extent(u, W, H);
  // a speech bubble is an oval whose outline we can't see: letter inside the ellipse inscribed in its area (bigger would
  // leave rectangular captions, which are labelled speech too). Free text fills a rectangle, inset like the lettering
  // in a caption box (a snug fit looks cramped and touches the border).
  if (isBubble(u.kind) && !u.chat) return ellipseRegion(cx, cy, hw * 0.95, hh * 0.95, hw * 0.03);
  const ax = hw * 0.08, ay = hh * 0.05;
  return rectRegion(cx - hw + ax, cy - hh + ay, cx + hw - ax, cy + hh - ay);
}

type Placed = { u: Unit; lay: Layout; cx: number; cy: number; bottom: number; stroke: boolean; at: (size: number) => Layout | null; more?: Placed[] };
// Effects are measured in source pixels, then scale with the lettering rather than the reader's zoom. A halo read from the
// mask itself (`style.em`) carries the source glyph size, because the unit's line height is no guide where the halo joins
// a column's glyphs into one run; it is never thinner than 0.15 em, as the pale rim is what keeps dark lettering readable
// over art, nor thicker than 0.25 em.
const sourceEm = (u: Unit) => u.style?.em ?? Math.max(1, (u.glyphH ?? 24) * 1.4);
const outlineEm = (u: Unit) => { const o = u.style?.outline; return !o ? 0 : u.style?.em ? clamp(o.width / u.style.em, 0.15, 0.25) : o.width / sourceEm(u); };
const effectShare = (u: Unit) => Math.max(outlineEm(u), (u.style?.glow?.radius ?? 0) / sourceEm(u), u.stroke && !u.style?.outline ? BG_RING : !isBubble(u.kind) && !u.chat ? TEXT_STROKE : 0);
// A unit this narrow (median interior row, share of the page's width) is set wider than its interior: see `layOut`. Measured to two
// decimals only: of the 234 tall units, the nearest narrow have 0.07 (ja-fix p68, p69), the nearest wider 0.08 (ja-b1 p13,
// zh-b1 p13, ja-fix p3, p5): within 10% of the cut-off, thin evidence (tuned on ja-fix).
const NARROW_W = 0.08;
// The parts of a two-utterance balloon (see `layOut`). PART_GAP: the least gap between two lines of different parts, in em of the larger size (the user's
// "about 0.3 em").
const PART_GAP = 0.3;
/**
 * The lettering of every unit of a page. A unit is one balloon (see `Unit`): its English is one block in its whole room, or, where
 * the pipeline cut the balloon (a peanut, a pinched or stepped one), one part per lobe, each laid out in its own room (a unit's lines
 * can never meet another's). Of several utterances of a balloon without lobes (`Unit.rooms`) a part per utterance is made, each in its
 * part of the room, and the balloon stays one block only where the parts cannot all reach the readable minimum
 * without their lines coming nearer than `PART_GAP` (see `chosen`; the plans made for that are the ones used). The parts of one balloon share a size
 * (`sharedSizes`). The parts come after the units in `own`; `home` is the unit they belong to.
 */
function layOut(units: Unit[], W: number, H: number, id: FontId): Placed[] {
  const m = metrics(id), min = Math.max(6, W * 0.011), ceil = W * 0.08;
  const heights = units.flatMap((u) => u.glyphH && /\p{L}/u.test(u.en) ? [u.glyphH] : []).sort((a, b) => a - b);
  const medianGlyph = heights[(heights.length - 1) >> 1] ?? 0;
  const floor = Math.min(W * 0.055, Math.max(W * 0.022, medianGlyph * 1.1));
  // Scanlation convention (Blambot's lettering guide: no hyphens in balloons) and the user's judgement (blind pairs, 2026-10-27/28): a word is cut only
  // where no stack of whole words reaches `WHOLE_FROM` times the readable minimum (typeset.ts `largest`).
  const biggest = (at: (size: number) => Layout | null, min: number, max: number) => largest(at, min, max, true);
  // The size rules for one unit lettered as one block in its room; `shared`: one of the parts of a balloon (lobes of a peanut, or an
  // utterance each), `others`: the other units of the page.
  const plan = (u: Unit, shared: boolean, others: Unit[]) => {
    let text = u.en;
    const sourceLines = u.src.split("\n").filter((l) => l.trim());
    const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(u.src);
    let region = regionOf(u, W, H);
    // A tall narrow bubble lettered in vertical CJK: its "glyph height" is a column's width or a fragment (6 to 149 px
    // measured on one page), no basis for a size, and the horizontal English takes the whole interior (the official
    // releases fill ~70% of its width). Size it from the interior alone. 2.6: the middle of the gap between the nearest room not
    // tall (2.46, ja-fix p12 "Wai—!!") and the nearest tall one (2.69, ja-fix p11), 5% from either; 299 CJK units on 50 pages.
    const tall = cjk && !u.chat && region.bottom - region.top > 2.6 * region.half(region.cy - 1, region.cy + 1);
    // scanlators set English about as tall as the source: a line's ink height (glyphH) is the em for CJK but only the
    // capital height (~0.7 em, set in capitals) for Spanish, so the Latin source gets the larger factor. Tiny readings
    // (furigana, one-glyph lines) get a floor so they don't shrink the text to a speck.
    const cap = tall || shared ? ceil : u.glyphH && /\p{L}/u.test(u.en) ? clamp(u.glyphH * (/\p{Script=Latin}/u.test(u.src) ? 1.5 : 1.4), floor, ceil) : W * 0.055;
    // A unit lettered much larger than the page's usual (a shout in big type) is sized from its own glyphs: its ceiling
    // grows with them and it gets less breathing room, instead of being held to the quiet bubbles' size.
    const loud = !tall && u.glyphH && medianGlyph ? clamp(u.glyphH / medianGlyph / 1.2, 1, 1.5) : 1;
    const longDialogue = isBubble(u.kind) && !u.chat && text.split(/\s+/).length >= 6;
    // Short phrases and existing name/honorific compounds need the same readable stack as long dialogue.
    // A lone exclamation still follows the page size, rather than filling a tall balloon.
    const narrowDialogue = (tall || shared) && (text.trim().split(/\s+/).length > 1 || /\p{L}{2}-\p{L}{2}/u.test(text));
    if (loud > 1.3) region = regionOf(u, W, H, 0.04);
    // width is all these have: a long text in one gets the least air (4%, the 6 px floor decides), a short one 6%; a short
    // text in a narrow bubble (under ~85 px: its few short lines never get near the outline) keeps 4.5% of the width instead
    // of the floor, as a column's whole width is what it has
    else if (tall || shared) region = regionOf(u, W, H, longDialogue ? 0.04 : 0.06, text.length <= 24);
    // A tall bubble under NARROW_W of the page's width (median interior row) is too narrow for English at the size the page
    // is lettered in: its longest word sets the size and the height goes unused. The block may run wider than the interior,
    // centred, by up to a quarter of the interior's width, as far as the outline's outer edge (the air plus 1% of the page)
    // and never past a neighbouring unit's box. So is a tall unit with neither a measured interior nor a validated container (free text over art, an
    // oval whose outline was not found): its area is only the source's column, and no outline stands in the way of a wider block.
    const rows = u.interior?.spans.map(([l, r]) => r - l).filter((w) => w > 0).sort((a, b) => a - b);
    if (tall && !u.chat && ((!u.interior && !u.contained) || (rows?.length ? rows[rows.length >> 1]! : 2 * region.half(region.cy - 1, region.cy + 1)) < NARROW_W * W)) {
      const w0 = 2 * region.half(region.cy - 1, region.cy + 1), gap = (dir: number) => others.reduce((g, o) => !(o.box.y1 < region.bottom && o.box.y2 > region.top) ? g : dir > 0 && o.box.x1 >= region.cx ? Math.min(g, o.box.x1 - region.cx - w0 / 2) : dir < 0 && o.box.x2 <= region.cx ? Math.min(g, region.cx - w0 / 2 - o.box.x2) : g, Infinity);
      region = widen(region, overflowBy(w0, region.air ?? 0, W, gap(-1), gap(1)));
    }
    if (!u.chat) text = englishBreaks(text); // a last resort: `layoutAt` breaks a word only where no stack of whole words fits
    // `fill`: the block may take 94% of the region's height instead of the usual whitespace (see "Size rule" below)
    const at = (r: Region, fill = false) => (s: number) => {
      const pad = effectShare(u) * s, room = r.bottom - r.top;
      // Limit the available height before breaking lines: rejecting the preferred stack afterward can discard a
      // perfectly fitting, shorter stack at the same size. Tall captions keep the same 20% breathing room as dialogue.
      const limit = longDialogue || tall ? room * (fill ? 0.94 : 0.8) : room;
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
      reach = shared ? 0.15 : 0.05;
      const c = centred(region, (q) => biggest(at(q), min, Math.max(min, cap)), reach);
      if (c) { if (shared) base = region; region = c.region; fit = c.fit; } // `base`: the block is centred again at its final size, see `place` below
    }
    // Expansion is safe only inside the erased rectangle, never onto unexamined art or another unit.
    if (!fit && isBubble(u.kind) && !u.interior && u.patch && !u.stroke) {
      const b = u.box;
      if (!others.some((o) => o.box.x1 < b.x2 && o.box.x2 > b.x1 && o.box.y1 < b.y2 && o.box.y2 > b.y1)) {
        const q = rectRegion(b.x1 + 2, b.y1 + 2, b.x2 - 2, b.y2 - 2), f = biggest(at(q), min, Math.max(min, cap));
        if (f) { region = q; fit = f; }
      }
    }
    fit ??= largest(at(region), 0.1, min)!; // impossible at readable size: keep all text inside the region, the largest layout that fits (a cut where it is bigger: no whole-word layout is readable either)
    // Size rule (typeset.ts `fillSize`): a unit fills its bubble by default, at 95% of the largest size that fits the whole region (edge
    // margins as laid out). Only lettering that is clearly small for its bubble keeps the whitespace it had: the unit's own size above,
    // raised toward the source's size where that fits (`up`). The source's size: the lettering's own glyph height, or for vertical lettering
    // (no usable glyph height) the OCR text box (typeset.ts `letteringEm`).
    const orig = tall || shared ? (u.text && cjk ? clamp(letteringEm(u.text, sourceLines) * 1.4, min, ceil) : 0) : cap;
    // A short text in a roomy bubble stops at 1.3 times the source lettering: past that it is a poster, not a fill (the ceiling alone allowed 82 px)
    const full = u.chat ? fit.size : Math.max(biggest(at(region, true), min, Math.max(min, ceil))?.size ?? 0, fit.size);
    const filled = u.chat ? undefined : fillSize(full, orig);
    // the 5% under the layout's limit never takes a unit that reads at the minimum below it (whole words win down to the minimum, so a
    // unit just above it must not end just under it)
    const fill = filled && Math.min(Math.max(filled, Math.min(min, full)), Math.max(1.3 * orig, fit.size));
    const up = !u.chat && !filled && orig > fit.size * 1.02 ? biggest(at(region, true), min, Math.max(min, orig))?.size ?? 0 : 0;
    return { u, region, fit, base, reach, at, fill, up, orig, stroke: !!u.stroke, narrowDialogue, shared };
  };
  type Item = ReturnType<typeof plan> & { scale?: number };
  const known = new Map<Unit, Item>(), planned = new Map<object, Item>(), group = new Map<number, number[]>();
  const place = (its: Item[], i: number, together?: number[]): Placed => {
    const { u, region: found, base, reach, fit, at: atIn, stroke, narrowDialogue } = its[i]!;
    // The parts of a balloon share a size (typeset.ts `sharedSizes`). A unit that is not filling is kept to 1.3 times its source's size.
    const members = together ?? (u.spread ? group.get(i) ?? [i] : [i]); // the parts of one balloon (`together`: those `chosen` is still lettering) and one utterance spread over lobes share a size
    const size = (its[i]!.scale ?? 1) * sharedSizes(members.map((j) => { const o = its[j]!; return o.fill ?? Math.max(o.up, o.narrowDialogue || o.shared ? o.fit.size : Math.min(o.fit.size, 1.3 * (o.orig || Infinity))); }))[members.indexOf(i)]!;
    // A lobe of a shared balloon may sit up to 15% of its height off the middle, wherever its largest size fits (a pinched
    // corner). The lobes share a size, usually below that one, and at it the middle often fits in whole words: centre the
    // block again for that size where it does.
    const whole = (q: Region) => { const l = atIn(q)(size); return l && !l.cut ? l : null; };
    const middle = base && size < fit.size - 0.01 ? centred(base, whole, reach) : null, region = middle?.region ?? found;
    const at = atIn(region, size > fit.size + 0.01);
    // Readability wins over prettier, smaller stacks in narrow dialogue; the interior still bounds every line.
    const lay = u.chat ? fit : narrowDialogue ? (Math.abs(size - fit.size) < 0.01 ? fit : at(size) ?? fit) : settle(at, size) ?? fit;
    return { u, lay, cx: u.chat ? region.cx - region.half(region.top, region.bottom) : region.cx, cy: region.cy, bottom: region.bottom, stroke, at };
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
      best = letter((scale = Math.max(scale * 0.92, floor)));
      ok = clear(best);
    }
    if (ok) {
      const list = rooms.map((p) => ({ en: p.en, room: p.room }));
      list.forEach((p, k) => planned.set(p, best.its[k]!));
      return { ...block, parts: list, spread: true };
    }
    known.set(block, plan(block, false, rest));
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
    for (let n = 0, other: Placed | undefined; n < 16 && !p.u.chat && (other = placed.slice(0, i).find((o, j) => !group.get(i)?.includes(j) && clash(p, o))); n++) { // parts of one balloon are disjoint
      const dy = rect(other!)[3] - rect(p)[1];
      if (!isBubble(p.u.kind) && p.cy + dy + p.lay.h / 2 <= p.bottom) p.cy += dy;
      else { // 8% smaller, never under the readable minimum (which itself is tried before stopping)
        const to = Math.max(min, p.lay.size * 0.92), smaller = to < p.lay.size ? p.at(to) : null;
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
  return (width < 0.08 ? round(width, 16) : [...round(width, 24), ...round(width / 2, 12)]).join(",");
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
  else if (stroke) shadows.push(ring(`rgb(${u.bg})`, BG_RING));
  if (u.style?.glow) {
    const g = u.style.glow, radius = g.radius / sourceEm(u);
    shadows.push(`0 0 ${radius}em rgba(${g.color},${g.strength})`, `0 0 ${radius * 0.5}em rgba(${g.color},${g.strength})`);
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
/** Pending lettering follows the same erase-before-English rule as the initial batch. */
async function showInpainted(activePage: string, layer: HTMLDivElement, pending: number[], key: string): Promise<boolean> {
  const { patches } = (await browser.runtime.sendMessage({ type: "patches", key })) as PatchReply;
  if (currentPage !== activePage) return false;
  return show(layer, pending.map((i): [number, string | undefined] => [i, patches[i] ?? undefined]));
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
  if (known && now - known.at < 400) return known.id;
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
const wide = (el: PageEl) => el.clientWidth >= Math.min(PAGE_W, document.documentElement.clientWidth * 0.6);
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
 * Look-ahead shown in the pill. Ahead = a long strip's reading-sized images below the screen within the 8 screens translated ahead (ready = overlay present;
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
      if (below.length) { target = below.length; ready = below.filter((el) => layers.has(el)).length; }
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
/** The pages not yet reached: below the screen, or past its side in the reading direction (left, in a right-to-left viewer; see pagesAhead), within ~8 screens (translation takes 6–17 s per image: that keeps it in front of normal reading without chasing the far end), at most `lookahead` of them, nearest first. */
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
    // Text over art waits for its inpainting (a unit is never up without its erase); the rest is up now.
    respell(r.units); // spellings fixed in the glossary panel this visit also reach pages that were translated or cached before
    const layer = newLayer(img, r.units), now: [number, string | undefined][] = [], pending: number[] = [];
    for (const [i, u] of r.units.entries()) if (u.pending) pending.push(i); else now.push([i, u.patch]);
    const failed = await show(layer, now);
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
    later = pending.length > 0;
    if (pending.length) void showInpainted(activePage, layer, pending, r.key)
      .catch((e) => { console.error("[translator] inpainting failed:", e); return true; })
      .then((unsafe) => finish(failed || unsafe)).catch(console.error);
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
  for (const img of layers.keys()) if (sources.get(img) !== srcOf(img) || !img.isConnected) dropLayer(img);
}
function tick() {
  const page = location.href.split("#")[0]!;
  if (page !== currentPage) {
    stopReader();
    for (const img of working.keys()) abandon(img);
    currentPage = page;
    const key = siteKey(page), changedSite = key !== enabledKey;
    enabledKey = key; errorKey = `error:${page}`;
    lastError = ""; paused = pausedFor(key); original = false; done = 0; redo = "";
    for (const img of layers.keys()) dropLayer(img);
    state = new WeakMap();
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
