// Content script: translate reading-sized images near the viewport on enabled sites.
import "./ext";
import type { PatchReply, TranslateReply } from "./ext";
import type { Unit } from "./pipeline";
import { ellipseRegion, englishBreaks, largest, layoutAt, layoutChat, rectRegion, settle, spanRegion, type Layout, type Metrics, type Region } from "./typeset";
import { DEFAULTS, FACES, faceCss, FONTS, normalize, siteKey, type FontId } from "./settings";

type State = "working" | "done" | "error";
let state = new WeakMap<HTMLImageElement, State>();
const layers = new Map<HTMLImageElement, HTMLDivElement>();
let currentPage = location.href.split("#")[0];
let enabledKey = siteKey(currentPage), errorKey = `error:${currentPage}`;
let auto = false, paused = false, original = false, font: FontId = DEFAULTS.font, inFlight = 0, done = 0, lastError = "";

// line-height ratios (and the faces) live in FONTS, settings.ts: typeset.ts breaks lines for exactly the CSS pitch
const style = document.createElement("style");
style.textContent = `
${Object.keys(FACES).map((name) => faceCss(name, browser.runtime.getURL(`fonts/${FACES[name]!.file}`))).join("\n")}
.tl-layer{position:absolute;pointer-events:none;z-index:2147483000;overflow:hidden}
.tl-layer.tl-hidden{display:none}
.tl-patch{position:absolute;background-size:100% 100%}
.tl-text{position:absolute;white-space:pre;text-align:center;transform:translate(-50%,-50%);font-family:var(--ff);font-weight:var(--fw);font-size:calc(var(--u,1px)*var(--s,16));line-height:var(--lh);-webkit-text-stroke:.035em currentColor}
.tl-caps .tl-text{text-transform:uppercase}
.tl-text.tl-chat{text-align:left;transform:translate(0,-50%)}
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
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const isBubble = (kind: string) => /^(?:speech|thought|shout|whisper)$/.test(kind);

// Canvas widths stand in for the DOM's: layout is computed once per unit and only the font-size scales on resize.
const WIDTH = new Map<FontId, Map<string, number>>();
const canvas = document.createElement("canvas").getContext("2d")!;
function metrics(id: FontId): Metrics {
  const f = FONTS[id], memo = WIDTH.get(id) ?? WIDTH.set(id, new Map()).get(id)!, spec = `${f.weight} 100px ${f.stack},sans-serif`;
  const measure = (word: string) => {
    let w = memo.get(word);
    if (w === undefined) { canvas.font = spec; w = canvas.measureText(f.caps ? word.toUpperCase() : word).width / 100; memo.set(word, w); }
    return w;
  };
  return { measure, space: measure(" "), lh: f.lh };
}
function styleFont(layer: HTMLDivElement) {
  const f = FONTS[font];
  layer.classList.toggle("tl-caps", f.caps);
  layer.style.setProperty("--ff", `${f.stack},sans-serif`);
  layer.style.setProperty("--fw", String(f.weight));
  layer.style.setProperty("--lh", String(f.lh));
}
// The faces load lazily (first use in the DOM); canvas measures the fallback font until they are in.
const fontsReady = new Map<FontId, Promise<unknown>>();
function loadFonts(id: FontId) {
  const f = FONTS[id], timeout = Promise.withResolvers<void>();
  setTimeout(timeout.resolve, 3000); // a missing face (AnimeAce and WildWords are optional) must not stall lettering
  if (!fontsReady.has(id)) fontsReady.set(id, Promise.race([Promise.allSettled(f.stack.split(",").map((face) => document.fonts.load(`${f.weight} 16px ${face}`))), timeout.promise]));
  return fontsReady.get(id)!;
}

// Centre and half-extent of where the English may go. The detected bubble box can include a tail or a neighbouring
// bubble, so the block is centred on the original lettering and only extends as far as the area allows on each side.
function extent(u: Unit, W: number, H: number, grow: number) {
  const b = u.box, a = u.area, cx = (b.x1 + b.x2) / 2, cy = (b.y1 + b.y2) / 2;
  const hw = Math.max((b.x2 - b.x1) / 2, Math.min(cx - a.x1, a.x2 - cx)) * grow, hh = Math.max((b.y2 - b.y1) / 2, Math.min(cy - a.y1, a.y2 - cy)) * grow;
  return { cx, cy, hw: Math.min(hw, cx, W - cx), hh: Math.min(hh, cy, H - cy) };
}
function regionOf(u: Unit, W: number, H: number, grow: number, airShare = 0.1): Region {
  if (u.interior && grow === 1) {
    const { y0, step, spans } = u.interior;
    let sw = 0, sx = 0, sy = 0, widest = 0, rows = 0;
    spans.forEach(([l, r], i) => {
      if (r <= l) return;
      sw += r - l; sx += ((r - l) * (l + r)) / 2; sy += (r - l) * (y0 + (i + 0.5) * step);
      widest = Math.max(widest, r - l); rows++;
    });
    if (sw) {
      // breathing room off the outline, a share of the bubble's smaller side
      const air = clamp(airShare * Math.min(widest, rows * step), 6, 36);
      let cx = sx / sw, cy = sy / sw, region = spanRegion(y0, step, spans, cx, cy, air);
      // A concave/joined interior's centroid can lie outside its spans. Centre in its longest roomy band instead.
      if (!region.half(cy, cy)) {
        let start = 0, best = 0;
        for (let i = 0; i <= spans.length; i++) {
          if (i < spans.length && spans[i]![1] - spans[i]![0] > widest * 0.6) continue;
          if (i - start > best) {
            best = i - start;
            const [l, r] = spans[(start + i - 1) >> 1]!;
            cx = clamp(sx / sw, l + air + 1, r - air - 1); cy = y0 + (start + i) * step / 2;
          }
          start = i + 1;
        }
        region = spanRegion(y0, step, spans, cx, cy, air);
      }
      return region;
    }
  }
  const { cx, cy, hw, hh } = extent(u, W, H, grow);
  // a speech bubble is an oval whose outline we can't see: letter inside the ellipse inscribed in its area (bigger would
  // leave rectangular captions, which are labelled speech too). Free text fills a rectangle, inset like the lettering
  // in a caption box (a snug fit looks cramped and touches the border).
  if (isBubble(u.kind) && !u.chat) return ellipseRegion(cx, cy, hw * 0.95, hh * 0.95, hw * 0.03);
  const ax = hw * 0.08, ay = hh * 0.05;
  return rectRegion(cx - hw + ax, cy - hh + ay, cx + hw - ax, cy + hh - ay);
}

type Placed = { u: Unit; lay: Layout; cx: number; cy: number; stroke: boolean; at: (size: number) => Layout | null };
// how far above the chapter's typical size a unit may go, by kind (default 1.5)
const SPREAD: Record<string, number> = { shout: 1.8, whisper: 1, narration: 1.15, sign: 1.15 };
// Effects are measured in source pixels, then scale with the lettering rather than the reader's zoom.
const effectShare = (u: Unit) => Math.max(u.style?.outline?.width ?? 0, u.style?.glow?.radius ?? 0) / Math.max(1, (u.glyphH ?? 24) * 1.4);
function arrange(units: Unit[], W: number, H: number, id: FontId): Placed[] {
  const m = metrics(id), min = Math.max(6, W * 0.011);
  const heights = units.flatMap((u) => u.glyphH && /\p{L}/u.test(u.en) ? [u.glyphH] : []).sort((a, b) => a - b);
  const medianGlyph = heights[(heights.length - 1) >> 1] ?? 0;
  const floor = Math.min(W * 0.055, Math.max(W * 0.022, medianGlyph * 1.1));
  const items = units.map((u, i) => {
    let text = u.en.replace(/(\p{L})-(?=\p{L})/gu, "$1\u2011"); // no line break inside hyphenated names and stutters
    const sourceLines = u.src.split("\n").filter((l) => l.trim());
    const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(u.src);
    let region = regionOf(u, W, H, 1);
    // A tall narrow bubble lettered in vertical CJK: its "glyph height" is a column's width or a fragment (6 to 149 px
    // measured on one page), no basis for a size, and the horizontal English takes the whole interior (the official
    // releases fill ~70% of its width). Size it from the interior alone.
    const tall = cjk && isBubble(u.kind) && !u.chat && region.bottom - region.top > 2.6 * region.half(region.cy - 1, region.cy + 1);
    // scanlators set English about as tall as the source: a line's ink height (glyphH) is the em for CJK but only the
    // capital height (~0.7 em, set in capitals) for Spanish, so the Latin source gets the larger factor. Tiny readings
    // (furigana, one-glyph lines) get a floor so they don't shrink the text to a speck.
    const cap = tall ? W * 0.08 : u.glyphH && /\p{L}/u.test(u.en) ? clamp(u.glyphH * (/\p{Script=Latin}/u.test(u.src) ? 1.5 : 1.4), floor, W * 0.08) : W * 0.055;
    // A unit lettered much larger than the page's usual (a shout in big type) is sized from its own glyphs: its ceiling
    // grows with them and it gets less breathing room, instead of being held to the quiet bubbles' size.
    const loud = !tall && u.glyphH && medianGlyph ? clamp(u.glyphH / medianGlyph / 1.2, 1, 1.5) : 1;
    if (loud > 1.3) region = regionOf(u, W, H, 1, 0.04);
    else if (tall) region = regionOf(u, W, H, 1, 0.06); // width is all these have: ~70% of the balloon like the official releases
    const longDialogue = isBubble(u.kind) && !u.chat && text.split(/\s+/).length >= 6;
    const narrowDialogue = tall && longDialogue;
    if (narrowDialogue) text = englishBreaks(text);
    const at = (r: Region) => (s: number) => {
      const pad = effectShare(u) * s;
      const inkRegion: Region = pad ? { ...r, top: r.top + pad, bottom: r.bottom - pad, half: (a, b) => Math.max(0, r.half(a - pad, b + pad) - pad) } : r;
      const lay = u.chat ? layoutChat(text, m, inkRegion, s) : layoutAt(text, m, inkRegion, s);
      // Long dialogue should retain the source's compact central block, not grow into a balloon-filling stack.
      // Narration is excluded: narrow vertical Japanese captions need their full height for horizontal English.
      const room = r.bottom - r.top;
      const blockH = tall ? room * 0.8 : u.glyphH && sourceLines.length >= 2 ? clamp(sourceLines.length * u.glyphH * 1.5, room * 0.35, room * 0.8) : room * 0.75;
      return longDialogue && lay && lay.h > blockH ? null : lay;
    };
    let stroke = !!u.stroke, fit = largest(at(region), min, Math.max(min, cap));
    if (narrowDialogue) {
      // A tail or occluding art can pull the interior centroid below its roomy band. Move only within that same
      // measured shape; every candidate still pays the air/effect padding and the dialogue height ceiling.
      const centred = region;
      for (const shift of [-0.15, -0.075, 0.075, 0.15]) {
        const r = { ...centred, cy: centred.cy + shift * (centred.bottom - centred.top) };
        const f = largest(at(r), min, Math.max(min, cap));
        if (f && (!fit || f.size > fit.size + 0.25)) { region = r; fit = f; }
      }
    }
    // Expansion is safe only inside the erased rectangle, never onto unexamined art or another unit.
    if (!fit && !u.interior && u.patch && !u.stroke) {
      const b = u.box;
      if (!units.some((o, j) => j !== i && o.box.x1 < b.x2 && o.box.x2 > b.x1 && o.box.y1 < b.y2 && o.box.y2 > b.y1)) {
        const r = rectRegion(b.x1 + 2, b.y1 + 2, b.x2 - 2, b.y2 - 2), f = largest(at(r), min, Math.max(min, cap));
        if (f) { region = r; fit = f; }
      }
    }
    fit ??= largest(at(region), 0.1, min)!; // impossible at readable size: keep all text inside the region
    return { u, text, region, fit, at: at(region), stroke, loud, tall, narrowDialogue };
  });
  // the page's typical size is the median of what the units can take; tall vertical bubbles count too (their text is
  // width-limited, so a short line in one must not blow up next to them)
  const sizes = items.filter((it) => !it.u.chat).map((it) => it.fit.size).sort((a, b) => a - b);
  const target = sizes[(sizes.length - 1) >> 1] ?? Infinity;
  const placed = items.map(({ u, region, fit, at, stroke, loud, tall, narrowDialogue }): Placed => {
    // one size per page with some variation: a short bubble doesn't blow up next to a long one; shouts may exceed it
    // and caption boxes (one lettering style) barely vary
    const size = narrowDialogue ? fit.size : Math.min(fit.size, target * (tall ? 1.3 : (SPREAD[u.kind] ?? 1.5) * loud));
    // Readability wins over prettier, smaller stacks in narrow dialogue; the interior still bounds every line.
    const lay = u.chat || narrowDialogue ? fit : settle(at, size, tall ? 9000 : undefined) ?? fit;
    return { u, lay, cx: u.chat ? region.cx - region.half(region.top, region.bottom) : region.cx, cy: region.cy, stroke, at };
  });
  // cramped pages: a block never overprints an earlier one, the later one shrinks instead
  const rect = (p: Placed) => {
    const pad = effectShare(p.u) * p.lay.size, x = p.u.chat ? p.cx : p.cx - p.lay.w / 2;
    return [x - pad, p.cy - p.lay.h / 2 - pad, x + p.lay.w + pad, p.cy + p.lay.h / 2 + pad] as const;
  };
  const clash = (a: Placed, b: Placed) => { const r = rect(a), s = rect(b); return r[0] < s[2] && s[0] < r[2] && r[1] < s[3] && s[1] < r[3]; };
  for (let i = 1; i < placed.length; i++) {
    for (let j = 0; j < i; j++) {
      for (let p = placed[i]!, n = 0; n < 8 && !p.u.chat && clash(p, placed[j]!); n++) p.lay = p.at(p.lay.size * 0.92) ?? p.lay;
    }
  }
  return placed;
}

// The outline of text over art: a ring of hard (unblurred) shadows. -webkit-text-stroke with paint-order ate into the
// glyphs in Firefox; shadows leave the fill untouched and look the same everywhere.
const ring = (color: string, width = 0.09) => Array.from({ length: 16 }, (_, i) => `${(width * Math.cos((i * Math.PI) / 8)).toFixed(4)}em ${(width * Math.sin((i * Math.PI) / 8)).toFixed(4)}em ${color}`).join(",");
const layerUnits = new WeakMap<HTMLDivElement, { units: Unit[]; W: number; H: number }>();
function lettering(layer: HTMLDivElement) {
  const { units, W, H } = layerUnits.get(layer)!;
  layer.querySelectorAll(".tl-text").forEach((e) => e.remove());
  for (const { u, lay, cx, cy, stroke } of arrange(units, W, H, font)) {
    const el = document.createElement("div");
    el.className = `tl-text${u.chat ? " tl-chat" : ""}`;
    el.textContent = lay.lines.join("\n");
    el.style.left = pct(cx, W);
    el.style.top = pct(cy, H);
    el.style.setProperty("--s", String(lay.size));
    // inline !important: dark-mode extensions (Dark Reader) override inline colours with their own !important rules
    el.style.setProperty("color", `rgb(${u.fg})`, "important");
    // Foreground thickening can swallow a thin measured outline, especially a pale rim around coloured lettering.
    if (u.style?.outline) el.style.setProperty("-webkit-text-stroke", "0", "important");
    const shadows: string[] = [], sourceEm = Math.max(1, (u.glyphH ?? 24) * 1.4);
    if (u.style?.outline) shadows.push(ring(`rgb(${u.style.outline.color})`, u.style.outline.width / sourceEm));
    else if (stroke) shadows.push(ring(`rgb(${u.bg})`));
    if (u.style?.glow) {
      const g = u.style.glow, radius = g.radius / sourceEm;
      shadows.push(`0 0 ${radius}em rgba(${g.color},${g.strength})`, `0 0 ${radius * 0.5}em rgba(${g.color},${g.strength})`);
    }
    if (shadows.length) el.style.setProperty("text-shadow", shadows.join(","), "important");
    layer.append(el);
  }
}
function place(img: HTMLImageElement) {
  const l = layers.get(img);
  if (!l) return;
  Object.assign(l.style, { left: `${img.offsetLeft}px`, top: `${img.offsetTop}px`, width: `${img.offsetWidth}px`, height: `${img.offsetHeight}px` });
  l.style.setProperty("--u", `${img.offsetWidth / img.naturalWidth}px`); // layout is in image pixels: resizing only rescales
}
const resized = new ResizeObserver((entries) => { for (const e of entries) place(e.target as HTMLImageElement); });

/** Returns the unit patch elements (same order as `units`). A pending unit's is empty until `applyPatches` fills it:
 * the original art shows meanwhile, under the English with its outline. */
function render(img: HTMLImageElement, units: Unit[]): HTMLDivElement[] {
  const W = img.naturalWidth, H = img.naturalHeight;
  const layer = document.createElement("div");
  layer.className = `tl-layer${auto && !paused && !original ? "" : " tl-hidden"}`;
  styleFont(layer);
  const patches = units.map((u) => {
    const patch = document.createElement("div");
    patch.className = "tl-patch";
    Object.assign(patch.style, { left: pct(u.box.x1, W), top: pct(u.box.y1, H), width: pct(u.box.x2 - u.box.x1, W), height: pct(u.box.y2 - u.box.y1, H) });
    if (u.patch) patch.style.backgroundImage = `url("${u.patch}")`;
    else if (u.pending) patch.dataset.pending = "1"; // lets scripted callers (the review harness) wait for the inpainting
    else solidPatch(patch, u);
    layer.append(patch);
    return patch;
  });
  layerUnits.set(layer, { units, W, H });
  lettering(layer); // after every patch: a later unit's patch must not cover an earlier unit's text
  img.after(layer);
  layers.set(img, layer);
  resized.observe(img);
  place(img);
  return patches;
}
function solidPatch(patch: HTMLDivElement, u: Unit) {
  patch.style.setProperty("background", `rgb(${u.bg})`, "important");
  patch.style.borderRadius = "6px";
}
/** Fill the pending patches when the background has inpainted them; where it failed, cover the lettering with a solid box. */
async function applyPatches(img: HTMLImageElement, activePage: string, units: Unit[], patchEls: HTMLDivElement[]) {
  try {
    const r = (await browser.runtime.sendMessage({ type: "patches", src: srcOf(img), page: activePage })) as PatchReply;
    for (const [i, el] of patchEls.entries()) {
      if (!units[i]!.pending) continue;
      const patch = r.patches[i];
      if (patch) el.style.backgroundImage = `url("${patch}")`; else solidPatch(el, units[i]!);
    }
  } catch {
    for (const [i, el] of patchEls.entries()) if (units[i]!.pending) solidPatch(el, units[i]!);
  }
  for (const el of patchEls) delete el.dataset.pending;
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
    await loadFonts(font);
    if (currentPage !== activePage) return;
    const patchEls = render(img, r.units);
    if (r.units.some((u) => u.pending)) void applyPatches(img, activePage, r.units, patchEls); // inpainting finishes after the text is up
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
    font = normalize(changes.settings.newValue).font;
    void loadFonts(font).then(() => { for (const layer of layers.values()) { styleFont(layer); lettering(layer); } });
  }
});
const initialPage = currentPage, initialKey = enabledKey;
browser.storage.local.get([initialKey, "settings"]).then((s) => {
  if (currentPage === initialPage) {
    auto = s[initialKey] === true;
    if (auto) void browser.storage.local.set({ [errorKey]: "" });
    paint();
  }
  font = normalize(s.settings).font;
});
