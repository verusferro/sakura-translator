import { expect, test } from "bun:test";
import { airFor, balloons, centred, ellipseRegion, englishBreaks, fillSize, joinRows, largest, layoutAt, layoutChat, overflowBy, rectRegion, settle, sharedSizes, spanRegion, splitRows, splitWords, widen, type Rows } from "../src/typeset";

// every glyph is half an em wide, spaces a quarter: widths are easy to reason about
const m = { measure: (w: string) => w.length * 0.5, space: 0.25, lh: 1.1 };
const width = (line: string, size: number) => (line.replace(/ /g, "").length * 0.5 + (line.split(" ").length - 1) * 0.25) * size;

test("short text stays on one line in a wide box, a long one wraps and stays inside the box", () => {
  const box = rectRegion(0, 0, 400, 100);
  expect(layoutAt("Give up.", m, box, 20)?.lines).toEqual(["Give up."]);
  const long = layoutAt("I wanted to get through no matter what, to save your pride", m, box, 20)!;
  expect(long.lines.length).toBeGreaterThan(1);
  for (const l of long.lines) expect(width(l, 20)).toBeLessThanOrEqual(400);
});

test("a bubble gets a tapered stack: the middle line is the longest", () => {
  const oval = ellipseRegion(200, 150, 200, 150, 0);
  const lay = layoutAt("Even if your head doesn't remember I will make your body remember it", m, oval, 36)!;
  expect(lay.lines.length).toBeGreaterThanOrEqual(3);
  const widths = lay.lines.map((l) => width(l, 36));
  expect(widths[Math.floor(widths.length / 2)]).toBe(Math.max(...widths));
});

test("a smaller size is chosen when it breaks much better, never a bigger one", () => {
  const oval = ellipseRegion(200, 100, 200, 100, 0), at = (s: number) => layoutAt("Oppa! You're giving up already?!", m, oval, s);
  const top = largest(at, 8, 60)!, settled = settle(at, top.size)!;
  expect(settled.size).toBeLessThanOrEqual(top.size);
  expect(settled.size).toBeGreaterThan(top.size * 0.8);
  expect(settled.cost).toBeLessThanOrEqual(top.cost);
});

test("line widths follow the interior: a pinched middle takes only narrow words", () => {
  // 200 px wide rows with a 60 px waist at y 80..120
  const spans: [number, number][] = Array.from({ length: 20 }, (_, i) => (i >= 8 && i < 12 ? [70, 130] : [0, 200]));
  const r = spanRegion(0, 10, spans, 100, 100, 0);
  expect(r.half(0, 20)).toBe(100);
  expect(r.half(85, 95)).toBe(30);
  expect(r.half(-5, 10)).toBe(0); // outside the sampled rows
  expect(layoutAt("Extraordinary", m, r, 20)).toBeNull(); // 130 px word, 60 px waist
  expect(layoutAt("Extraordinary", m, rectRegion(0, 0, 200, 200), 20)).not.toBeNull();
});

test("largest size shrinks with the box and is null when nothing readable fits", () => {
  const text = "Guilds with power broke free of nations and chased their own desires.";
  const at = (w: number, h: number) => (s: number) => layoutAt(text, m, rectRegion(0, 0, w, h), s);
  const big = largest(at(200, 300), 6, 80)!, small = largest(at(100, 150), 6, 80)!;
  expect(big.size).toBeGreaterThan(small.size);
  expect(largest(at(10, 10), 6, 80)).toBeNull();
});

test("chat messages stay on their own lines", () => {
  const lay = layoutChat("alice: hi\nbob: how are you doing today my friend", m, rectRegion(0, 0, 140, 200), 20)!;
  expect(lay.lines[0]).toBe("alice: hi");
  expect(lay.lines.length).toBeGreaterThan(2);
});

test("a tall bubble's block is centred on its midline at the block's rows, near the middle of its height", () => {
  // 100 px wide rows from y 0 to 300, leaning right at the top (x 60..160) and left at the bottom (x 0..100). A tail has
  // pulled the starting axis to x 50, 30 px off the midline (80) at the middle.
  const spans: [number, number][] = Array.from({ length: 30 }, (_, i) => [60 - 2 * i, 160 - 2 * i]);
  const r = spanRegion(0, 10, spans, 50, 150, 0);
  const text = "Please stop pushing me around like this every single day";
  const fit = (reg: typeof r) => largest((s) => layoutAt(text, m, reg, s), 6, 60);
  const c = centred(r, fit)!;
  expect(c).not.toBeNull();
  expect(Math.abs(c.region.cy - 150)).toBeLessThanOrEqual(0.05 * 300);
  // the midline at row y is 110 - y/5: the axis is its mean over the rows the block covers, not the 50 px start
  expect(Math.abs(c.region.cx - (110 - c.region.cy / 5))).toBeLessThan(2);
  // every line stays inside the interior at its own rows
  const top = c.region.cy - c.fit.h / 2, line = c.fit.h / c.fit.lines.length;
  c.fit.lines.forEach((l, k) => expect(width(l, c.fit.size) / 2).toBeLessThanOrEqual(c.region.half(top + k * line, top + (k + 1) * line)));
});

test("centred() maximises size inside a 5% window, prefers the middle on near ties, and gives up when nothing fits", () => {
  const oval = ellipseRegion(100, 150, 100, 150, 0);
  const text = "Please stop pushing me around like this every single day";
  const fit = (reg: typeof oval) => largest((s) => layoutAt(text, m, reg, s), 6, 60);
  // Discrete line counts need not be optimal exactly at the middle, even in a symmetric oval.
  expect(Math.abs(centred(oval, fit)!.region.cy - 150)).toBeLessThanOrEqual(15);
  expect(centred(oval, () => null)).toBeNull();
  // The room grows upward, but the block may not chase it beyond 5% of the height.
  const lopsided = (reg: typeof oval) => ({ size: 40 - 0.4 * (reg.cy - 105), lines: ["x"], w: 1, h: 10, cost: 0 });
  expect(centred(oval, lopsided)!.region.cy).toBe(135);
  const nearlyFlat = (reg: typeof oval) => ({ ...lopsided(reg), size: 40 - 0.01 * (reg.cy - 135) });
  expect(centred(oval, nearlyFlat)!.region.cy).toBe(150);
});

test("at the size a block ends up with, centred() lands in the middle, not where the largest size would have fit", () => {
  const oval = ellipseRegion(100, 150, 100, 150, 0);
  const rising = (reg: typeof oval) => ({ size: 40 - 0.4 * (reg.cy - 105), lines: ["x"], w: 1, h: 10, cost: 0 });
  expect(centred(oval, rising, 0.15)!.region.cy).toBeLessThan(120); // the largest size is up in the corner
  expect(centred(oval, (reg) => ({ ...rising(reg), size: 20 }), 0.15)!.region.cy).toBe(150); // every place fits one fixed size: the middle
});

test("a sentence that runs over two lobes is cut where a break is cheap, each part about its lobe's share of the letters", () => {
  expect(splitWords("What a great female. Can I call her again?", [1, 1])).toEqual(["What a great female.", "Can I call her again?"]);
  expect(splitWords("What a great female. Can I call her again?", [3, 1]).join(" ")).toBe("What a great female. Can I call her again?");
  expect(splitWords("one two three four five six", [1, 1, 1])).toEqual(["one two", "three four", "five six"]);
  expect(splitWords("Hmph", [1, 1])).toEqual(["Hmph"]); // fewer words than lobes: not cut
});

test("shared balloon lobes group transitively, but neighbouring interiors stay separate", () => {
  const rows = (l: number, r: number): Rows => ({ y0: 0, step: 4, spans: Array.from({ length: 20 }, () => [l, r]) });
  expect(balloons([rows(0, 100), rows(70, 170), rows(140, 240), rows(245, 345), undefined])).toEqual([[0, 1, 2], [3], [4]]);
  expect(balloons([rows(0, 0), rows(0, 100), rows(100, 200)])).toEqual([[0], [1], [2]]);
});

test("a flat interior keeps the pixels it shares with a layout-only shape, whichever lobe is nearer", () => {
  const rows = (l: number, r: number, shape?: true): Rows => ({ y0: 0, step: 4, spans: Array.from({ length: 5 }, () => [l, r]), ...(shape && { shape }) });
  const flat = rows(0, 100), soft = rows(70, 170, true);
  const [pf, ps] = splitRows([flat, soft]);
  expect(pf!.spans.every(([l, r]) => l === 0 && r === 100)).toBe(true); // the midline would have cut it at 85
  expect(ps!.spans.every(([l, r]) => l === 100 && r === 170)).toBe(true);
  expect(splitRows([soft, flat]).map((r) => r.spans[0])).toEqual([[100, 170], [0, 100]]); // not a matter of order
});

test("lobes of one balloon split their shared pixels at the midline between their centres, and keep what is their own", () => {
  const rows = (l: number, r: number, y0 = 0): Rows => ({ y0, step: 4, spans: Array.from({ length: 5 }, () => [l, r]) });
  const a = rows(0, 100), b = rows(70, 170), before = JSON.stringify([a, b]);
  const [pa, pb] = splitRows([a, b]);
  expect(pa!.spans.every(([l, r]) => l === 0 && r === 85)).toBe(true); // centres 50 and 120: the cut is at 85
  expect(pb!.spans.every(([l, r]) => l === 85 && r === 170)).toBe(true);
  expect(JSON.stringify([a, b])).toBe(before);
  // interiors that do not touch are left as they are
  expect(splitRows([a, rows(200, 300)]).map((r) => r.spans[0])).toEqual([[0, 100], [200, 300]]);
});

test("split parts never share a pixel, also when the lobes' rows are offset, and a unit with nothing left keeps its interior", () => {
  // a leans left and down, b right and up, their rows 3 px out of step
  const lean = (y0: number, from: number): Rows => ({ y0, step: 4, spans: Array.from({ length: 30 }, (_, i): [number, number] => [from + 3 * i, from + 120 + 3 * i]) });
  const parts = splitRows([lean(0, 0), { y0: 3, step: 4, spans: lean(3, 40).spans.reverse() }]);
  const at = (r: Rows, y: number) => r.spans[Math.floor((y - r.y0) / r.step)];
  for (const [i, [l, r]] of parts[0]!.spans.entries()) {
    const y = parts[0]!.y0 + (i + 0.5) * 4, s = at(parts[1]!, y);
    if (s && r > l && s[1] > s[0]) expect(Math.min(r, s[1]) - Math.max(l, s[0])).toBeLessThanOrEqual(0);
  }
  const inner: Rows = { y0: 0, step: 4, spans: [[40, 60], [40, 60]] };
  expect(splitRows([{ y0: 0, step: 4, spans: [[0, 100], [0, 100]] }, inner])[1]).toBe(inner);
});

test("the air margin cannot consume narrow partitioned lobes", () => {
  const parts = splitRows([0, 1].map((x): Rows => ({ y0: 0, step: 4, spans: Array.from({ length: 20 }, () => [x, x + 16]) })));
  expect(parts.map((r) => r.spans[0]![1] - r.spans[0]![0])).toEqual([9, 8]);
  for (const [i, p] of parts.entries()) {
    const [l, r] = p.spans[0]!, region = spanRegion(p.y0, p.step, p.spans, (l + r) / 2, 40, 6);
    expect(region.half(38, 42)).toBeGreaterThan(0);
    const text = i ? "Second lobe." : "First lobe.";
    const fit = largest((s) => layoutAt(text, m, region, s), 0.1, 11)!;
    expect(fit).not.toBeNull();
    expect(fit.lines.join(" ")).toBe(text);
    expect(fit.w).toBeLessThanOrEqual(r - l);
  }
  // An ordinary bubble's padding is unchanged.
  expect(spanRegion(0, 4, [[0, 100], [0, 100]], 50, 4, 6).half(1, 5)).toBe(44);
});

test("existing compound and honorific hyphens wrap without changing characters, stutters stay attached", () => {
  const narrow = rectRegion(0, 0, 75, 240);
  for (const text of ["Setoki-sensei?", "mother-in-law", "well-known"]) {
    const lay = layoutAt(text, m, narrow, 20)!;
    expect(lay).not.toBeNull();
    expect(lay.lines.length).toBeGreaterThan(1);
    expect(lay.lines.join("")).toBe(text);
    for (const line of lay.lines) expect(width(line, lay.size)).toBeLessThanOrEqual(75);
    expect(layoutAt(text, m, rectRegion(0, 0, 400, 100), 20)?.lines).toEqual([text]);
  }
  expect(layoutAt("S-sensei?", m, narrow, 20)).toBeNull();
  expect(layoutAt("S-s-sensei?", m, narrow, 20)).toBeNull();
});

test("short tall dialogue can form a readable stack with discretionary English breaks", () => {
  const r = ellipseRegion(80, 180, 70, 170, 6);
  const text = "The girls’ restroom…";
  const whole = largest((s) => layoutAt(text, m, r, s), 6, 80)!;
  const broken = largest((s) => layoutAt(englishBreaks(text), m, r, s), 6, 80)!;
  expect(broken.size).toBeGreaterThan(whole.size * 1.2);
  expect(broken.lines.join("").replaceAll("-", "")).toBe(text.replaceAll(" ", ""));
  expect(broken.lines.some((l) => l.endsWith("-"))).toBe(true);
  expect(englishBreaks("restroom…")).toBe("rest\u00adroom…");
  // A usable dictionary break wins over the emergency midpoint.
  expect(englishBreaks("bathroom…")).toBe("bath\u00adroom…");
  expect(englishBreaks("something")).toBe("some\u00adthing");
  expect(englishBreaks("remember")).toBe("remem\u00adber"); // not the emergency midpoint reme-mber
  expect(englishBreaks("members.")).toBe("mem\u00adbers.");
  // a seven-letter word with no dictionary break stays whole (no sta-rted)
  for (const word of ["started", "shorter"]) expect(englishBreaks(word).replaceAll("\u00ad", "")).toBe(word);
  expect(englishBreaks("started")).toBe("started");
  for (const dash of ["—", "–", "-"]) {
    const broken = englishBreaks(`announcement${dash}`);
    expect(broken).toContain("\u00ad");
    expect(broken.replaceAll("\u00ad", "")).toBe(`announcement${dash}`);
  }
  for (const token of ["S-s-sensei?", "well-known", "Huh?", "Six", "SIX"]) expect(englishBreaks(token)).toBe(token);
  // a capital marks a name, unless the word opens a sentence
  expect(englishBreaks("Tell Setatoki now")).toBe("Tell Setatoki now");
  expect(englishBreaks("Masturbation♥")).toContain("\u00ad");
  expect(englishBreaks("Stop. Masturbation")).toContain("\u00ad");
  const wide = layoutAt(englishBreaks(text), m, rectRegion(0, 0, 500, 100), 20)!;
  expect(wide.lines).toEqual([text]); // discretionary marks do not alter text when no break is needed
});

test("an off-centre caption cannot put a line box beyond its painted boundary", () => {
  const r = { ...rectRegion(0, 0, 100, 40), cy: 9.7 };
  // Checking only 94% of line pitch admitted this 20px line at y=-0.3.
  expect(layoutAt("Hello", { ...m, lh: 1 }, r, 20)).toBeNull();
  const lay = largest((s) => layoutAt("Hello", { ...m, lh: 1 }, r, s), 1, 20)!;
  expect(r.cy - lay.h / 2).toBeGreaterThanOrEqual(r.top);
  expect(r.cy + lay.h / 2).toBeLessThanOrEqual(r.bottom);
});

test("a reserved central block is fitted before choosing its line stack", () => {
  const room = rectRegion(0, 0, 150, 300), block = { ...room, top: 90, bottom: 210 };
  const text = "Please bring the papers to the office before the meeting";
  const lay = largest((s) => layoutAt(text, m, block, s), 6, 60)!;
  expect(lay.h).toBeLessThanOrEqual(120);
  expect(block.cy - lay.h / 2).toBeGreaterThanOrEqual(block.top);
  expect(block.cy + lay.h / 2).toBeLessThanOrEqual(block.bottom);
  expect(lay.lines.join(" ")).toBe(text);
});

test("a word is cut only when no stack of whole words fits at 70% of the cut size", () => {
  const box = rectRegion(0, 0, 100, 120);
  const sized = (text: string) => largest((s) => layoutAt(englishBreaks(text), m, box, s), 6, 60)!;
  // "permission" is 5 em: whole at size 20, against ~29 with a cut: whole words win
  const whole = sized("Without permission");
  expect(whole.cut).toBe(false);
  expect(whole.lines).toEqual(["Without", "permission"]);
  // "masturbation" is 6 em: whole at size 16.5, under 70% of the cut size, so the word breaks
  const cut = sized("Stop masturbation");
  expect(cut.cut).toBe(true);
  expect(cut.lines.some((l) => l.endsWith("-"))).toBe(true);
  expect(cut.lines.join("").replaceAll("-", "")).toBe("Stopmasturbation");
  // at one size the whole-word stack wins whenever it exists
  expect(layoutAt(englishBreaks("Without permission"), m, box, 18)?.cut).toBe(false);
});

test("a short word is never split, however narrow the box", () => {
  const narrow = rectRegion(0, 0, 20, 600);
  for (const word of ["SIX", "S-IX", "Six", "Hmph", "Stop"]) {
    const lay = largest((s) => layoutAt(englishBreaks(word), m, narrow, s), 6, 40);
    expect(lay?.lines ?? [word]).toEqual([word]);
  }
});

test("an em dash is a break point and adds no hyphen", () => {
  const lay = layoutAt("finished—imperial ejaculation", m, rectRegion(0, 0, 130, 300), 20)!;
  expect(lay.lines.join("")).toBe("finished—imperialejaculation");
  expect(lay.lines.some((l) => l.endsWith("—"))).toBe(true);
  expect(lay.cut).toBe(false);
});

test("a trailing run of 2+ hearts may leave its word, only where whole words don't fit, and no heart stands alone", () => {
  // "kitty♥♥" is 3.5 em, 35 px at size 10; "my kitty♥♥" is 52.5 px
  const whole = layoutAt("my kitty♥♥", m, rectRegion(0, 0, 40, 400), 10)!;
  expect(whole.lines).toEqual(["my", "kitty♥♥"]);
  expect(whole.cut).toBe(false);
  // too narrow for the word and its hearts together: the run drops to the next line, no hyphen is added
  const cut = layoutAt("kitty♥♥", m, rectRegion(0, 0, 30, 400), 10)!;
  expect(cut.lines).toEqual(["kitty", "♥♥"]);
  expect(cut.cut).toBe(true);
  // a run of one heart stays with its word
  expect(layoutAt("kitty♥", m, rectRegion(0, 0, 28, 400), 10)).toBeNull();
  // inside a run of 3+: breaks leave at least two hearts on the new line, never one alone
  for (const text of ["NGH♥♥♥", "NGH♥♥♥♥♥♥"]) {
    const lay = layoutAt(text, m, rectRegion(0, 0, 25, 400), 10)!;
    expect(lay.lines.join("")).toBe(text);
    expect(lay.lines.length).toBeGreaterThan(1);
    for (const line of lay.lines) expect(line).not.toBe("♥");
    for (const line of lay.lines.slice(1)) expect([...line].length).toBeGreaterThanOrEqual(2);
  }
  // so the word, not its hearts, sets the size: at 16 only the cut fits 40 px
  const box = rectRegion(0, 0, 40, 400);
  expect(layoutAt("my kitty♥♥", m, box, 16)?.lines).toEqual(["my", "kitty", "♥♥"]);
});

test("the lobes of a balloon share a size, but a roomy lobe is not cut below 1.2x the tight one", () => {
  const same = (got: number[], want: number[]) => got.forEach((v, i) => expect(v).toBeCloseTo(want[i]!, 6));
  same(sharedSizes([17.5, 21.7]), [17.5, 21]); // 21.7 would be 1.24x the tight lobe's
  same(sharedSizes([17.5, 20]), [17.5, 20]); // within the ratio: own size
  same(sharedSizes([30, 12, 14]), [14.4, 12, 14]);
  same(sharedSizes([20]), [20]);
  same(sharedSizes([17.5, 21.7], 1), [17.5, 17.5]); // ratio 1: one size, the smallest's
});

test("a long word joined to the next by a dash is hyphenated before the block shrinks to fit it whole", () => {
  const text = "It's your own responsibility—it's all your fault, right!?", box = rectRegion(0, 0, 120, 250);
  expect(englishBreaks(text)).toContain("respon\u00adsi\u00adbil\u00adity—it's"); // each word of the token on its own
  const plain = largest((s) => layoutAt(text, m, box, s), 6, 60)!, broken = largest((s) => layoutAt(englishBreaks(text), m, box, s), 6, 60)!;
  expect(broken.cut).toBe(true);
  expect(broken.size).toBeGreaterThan(plain.size * 1.5);
  expect(broken.lines.join("").replaceAll("-", "").replace(/\s/g, "")).toBe(text.replaceAll("-", "").replace(/\s/g, ""));
  // wide enough for the whole word at a fair size: no hyphen
  const wide = largest((s) => layoutAt(englishBreaks(text), m, rectRegion(0, 0, 150, 250), s), 6, 60)!;
  expect(wide.cut).toBe(false);
  expect(wide.lines).toContain("responsibility—");
  // names and compounds stay whole
  expect(englishBreaks("Setatoki-sensei")).toBe("Setatoki-sensei");
});

test("a short text in a narrow bubble may sit closer to the outline than the 6 px floor, other text may not", () => {
  expect(airFor(0.06, 44, 44)).toBe(6); // the usual floor
  expect(airFor(0.06, 44, 44, true)).toBeCloseTo(2.64, 6); // the share (6% of 44) is all it keeps
  expect(airFor(0.01, 44, 44, true)).toBeCloseTo(1.98, 6); // else 4.5% of the width
  expect(airFor(0.01, 200, 200, true)).toBe(6); // never above the floor
  expect(airFor(0.06, 200, 200, true)).toBe(12); // roomy bubbles: the share decides
  expect(airFor(0.1, 900, 900, true)).toBe(36);
});

test("size rule: fill at 0.95 of the largest fit, unless the source lettering is under 0.6 of it", () => {
  expect(fillSize(40, 40)).toBeCloseTo(38, 6); // lettering as big as the bubble: fill it
  expect(fillSize(40, 24)).toBeCloseTo(38, 6); // exactly 0.6: still fills
  expect(fillSize(40, 23.9)).toBeUndefined(); // clearly small lettering keeps its whitespace
  expect(fillSize(60, 12)).toBeUndefined();
  expect(fillSize(40, 30, 0.9, 0.8)).toBeUndefined(); // parameters
  // against a real layout: the filled size lays out inside the region at 94% of its height
  const r = rectRegion(0, 0, 200, 300), text = "Please stop pushing me around like this every single day";
  const full = largest((s) => layoutAt(text, m, r, s), 6, 80)!, size = fillSize(full.size, full.size)!;
  const lay = layoutAt(text, m, r, size)!;
  expect(lay.h).toBeLessThanOrEqual(300);
  expect(size / full.size).toBeCloseTo(0.95, 6);
});

test("tighter leading (an all-caps face's cap height plus a small gap) fits more size into a box that is short for its text", () => {
  const box = rectRegion(0, 0, 400, 140), text = "Are you trying to make me feel this miserable?!";
  const loose = largest((s) => layoutAt(text, { ...m, lh: 1.05 }, box, s), 6, 80)!, tight = largest((s) => layoutAt(text, { ...m, lh: 0.83 }, box, s), 6, 80)!;
  expect(tight.size).toBeGreaterThan(loose.size * 1.04);
  expect(tight.h).toBeLessThanOrEqual(140);
  // a width-limited stack gains nothing but shrinks in height: same size, shorter block
  const wide = rectRegion(0, 0, 150, 600), a = largest((s) => layoutAt("Wide words here", { ...m, lh: 1.05 }, wide, s), 6, 80)!, b = largest((s) => layoutAt("Wide words here", { ...m, lh: 0.83 }, wide, s), 6, 80)!;
  expect(b.size).toBeGreaterThanOrEqual(a.size);
});

// A narrow bubble's English may run wider than its interior (src/content.ts `arrange`), which lets its size follow the height
test("a widened narrow region gives the same text a bigger size, with the same axis and no room where there was none", () => {
  const spans: [number, number][] = [[0, 0], ...Array.from({ length: 30 }, (): [number, number] => [10, 80]), [0, 0]];
  const r = spanRegion(0, 10, spans, 45, 150, 4), w = widen(r, 8), text = "Catch your breath.";
  expect(w.half(10, 39)).toBe(r.half(10, 39) + 8);
  expect(w.half(0, 9)).toBe(0);
  expect(w.axis!(40).half(10, 39)).toBe(r.axis!(40).half(10, 39) + 8);
  expect(r.air).toBe(4);
  const size = (q: typeof r) => largest((s) => layoutAt(text, m, q, s), 6, 80)!.size;
  expect(size(w)).toBeGreaterThan(size(r) * 1.2);
});

test("a narrow bubble overflows by at most a quarter of its width, its outline's outer edge, and never into a neighbour", () => {
  expect(overflowBy(60, 6, 1280, Infinity, Infinity)).toBeCloseTo(9, 6); // 0.125 * (60 + 12) = 9: a quarter of the width in all
  expect(overflowBy(200, 6, 1280, Infinity, Infinity)).toBeCloseTo(6 + 12.8, 6); // the outline's outer edge
  expect(overflowBy(60, 6, 1280, 2, Infinity)).toBe(2);
  expect(overflowBy(60, 6, 1280, Infinity, 0)).toBe(0);
  expect(overflowBy(60, 6, 1280, -3, Infinity)).toBe(0); // a neighbour already inside the interior's edge
});

// a balloon of discs (radius r at x = cs) as the rows a unit sees: its own disc, one run per row
const discs = (cs: number[], r = 60, step = 4): Rows[] => cs.map((cx) => ({ y0: 0, step, spans: Array.from({ length: (2 * r) / step }, (_, i): [number, number] => { const h = Math.sqrt(Math.max(0, r * r - (r - (i + 0.5) * step) ** 2)); return [Math.round(cx - h), Math.round(cx + h)]; }) }));

test("two units over one oval balloon join into its rows, the lobes of a peanut balloon do not", () => {
  const oval = discs([60, 100], 60); // two discs 40 apart: the union is an oval, every row one run
  const joined = joinRows(oval)!;
  expect(joined.y0).toBe(0);
  expect(joined.spans.length).toBe(30);
  expect(joined.spans[15]).toEqual([oval[0]!.spans[15]![0], oval[1]!.spans[15]![1]]);
  const peanut = discs([60, 140], 60); // 80 apart: the rows above and below the waist have two runs, 25% of them
  expect(joinRows(peanut)).toBeNull();
  expect(joinRows(peanut, 0.3)!.spans[15]).toEqual([0, 200]); // a looser limit keeps the longest run of a split row
  expect(joinRows([{ ...oval[0]!, step: 2 }, oval[1]!])).toBeNull(); // rows sampled differently
});

test("a long text beside a short one fits the joined balloon far larger than its own part of it", () => {
  const [left, right] = discs([60, 100], 60) as [Rows, Rows], [partL, partR] = splitRows([left, right]) as [Rows, Rows];
  expect(partR.spans[15]![0]).toBeGreaterThanOrEqual(80); // the nearest-centre cut gives the right unit the right half only
  const text = "And in a position where you reach so deep already, I can feel every inch of it";
  const room = (r: Rows) => { const mid = r.spans.map(([l, x]) => (l + x) / 2).reduce((a, b) => a + b) / r.spans.length; return spanRegion(r.y0, r.step, r.spans, mid, r.y0 + (r.spans.length * r.step) / 2, 6); };
  const size = (r: Rows) => largest((s) => layoutAt(text, m, room(r), s), 4, 60)!.size;
  expect(size(joinRows([left, right])!)).toBeGreaterThan(1.5 * size(partR));
  expect(partL.spans[15]![1]).toBeLessThanOrEqual(partR.spans[15]![0]);
});
