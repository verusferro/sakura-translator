import { expect, test } from "bun:test";
import { airFor, apart, without, balloonParts, centred, ellipseRegion, englishBreaks, fillSize, largest, layoutAt, layoutChat, OUTLINE, overflowBy, partition, REACH, rectRegion, settle, sharedSizes, spanRegion, splitWords, squeeze, tightest, widen, WHOLE_FROM, type Region, type Rows, turn, turnedRoom } from "../src/typeset";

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

// a sentence lettered in a box, its glyphs at `q` of their width, as content.ts letters a squeezed balloon
const squeezedIn = (w: number, h: number) => squeeze((q) => largest((s) => layoutAt("I never said anything like that", { measure: (x) => q * m.measure(x), space: q * m.space, lh: m.lh }, rectRegion(0, 0, w, h), s), 6, 40)!, (l) => l.size, 0.72);

test("a tall narrow balloon is squeezed: its letters stand taller than at full width", () => {
  const full = largest((s) => layoutAt("I never said anything like that", m, rectRegion(0, 0, 90, 400), s), 6, 40)!;
  const { q, value } = squeezedIn(90, 400);
  expect(q).toBeLessThan(1);
  expect(value.size).toBeGreaterThan(full.size * 1.2);
  for (const l of value.lines) expect(width(l, value.size) * q).toBeLessThanOrEqual(90);
});

test("a wide balloon keeps full width: narrower letters would stand no taller", () => {
  expect(squeezedIn(600, 120).q).toBe(1);
});

test("of the widths that letter about as tall as the narrowest, the widest is taken", () => {
  // the size rises to 30 at q = .88 and stays there
  expect(squeeze((q) => q, (q) => (q <= 0.89 ? 30 : 20), 0.72).q).toBeCloseTo(0.88);
  // a gain too small to see squeezes nothing
  expect(squeeze((q) => q, (q) => (q < 1 ? 21 : 20), 0.72).q).toBe(1);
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

test("a list keeps one item per row and wraps only inside an item", () => {
  const items = ["·Electrode pads ×4", "·Local electrode clip (lead wire, small)", "·Urethral middle electrode", "·Electrode clips ×2"];
  const lay = layoutChat(items.join("\n"), m, rectRegion(0, 0, 240, 300), 20)!;
  expect(lay.lines.filter((l) => l.startsWith("·"))).toHaveLength(items.length); // a bullet at every item's first row, none mid-row
  expect(lay.lines.filter((l) => l.includes("·", 1))).toHaveLength(0);
  expect(lay.lines.length).toBeGreaterThan(items.length); // the long item is the only one wrapped
  expect(lay.lines[0]).toBe(items[0]!);
});

test("a list's bullet stays with its item's first word: no row ends on the bullet", () => {
  for (let size = 10; size <= 40; size += 2) {
    const lay = layoutChat("• Electrode pads ×4 and the rest of the long item\n• Clip", m, rectRegion(0, 0, 150, 400), size);
    if (lay) for (const l of lay.lines) expect(l).not.toBe("•");
  }
  expect(layoutChat("• Pads ×4", m, rectRegion(0, 0, 150, 400), 20)!.lines).toEqual(["• Pads ×4"]);
});

test("rows are laid out in a measured interior too, left-aligned at its edge", () => {
  const room = spanRegion(0, 10, Array.from({ length: 30 }, () => [0, 200] as [number, number]), 100, 150, 0); // a white box 200 wide, 300 tall
  const lay = layoutChat("·Electrode pads ×4\n·Electrode clips ×2", m, room, 20)!;
  expect(lay.lines).toEqual(["·Electrode pads ×4", "·Electrode clips ×2"]);
  expect(lay.edge).toBe(100); // a measured interior has no row at its bottom edge itself: the rows still see the whole width
});

test("rows take the width of the band of rows they stand in, not of the narrowest row of the region (a tip, a tail)", () => {
  // 8 rows 6 wide, 40 rows 260 wide, 8 rows 6 wide: the whole region's narrowest row is 6
  const widths = [...Array(8).fill(6), ...Array(40).fill(260), ...Array(8).fill(6)] as number[];
  const room = spanRegion(0, 4, widths.map((w): [number, number] => [150 - w / 2, 150 + w / 2]), 150, 112, 0);
  const lay = layoutChat("·Pads ×4\n·Clip (small)\n·Electrode", m, room, 20)!;
  expect(lay.lines).toEqual(["·Pads ×4", "·Clip (small)", "·Electrode"]);
  expect(lay.edge).toBe(130); // the band is 3 rows of 22 px in the middle: as wide as the 260 px rows
  expect(layoutChat("·Pads ×4\n·Clip (small)\n·Electrode", m, room, 400)).toBeNull(); // too tall for the room: null, never a size of nothing
  const thin = spanRegion(0, 4, widths.map((): [number, number] => [149, 151]), 150, 112, 0);
  expect(layoutChat("·Pads", m, thin, 20)).toBeNull(); // a word wider than the room
});

test("a tall bubble's block is centred on its midline at the block's rows, near the middle of its height", () => {
  // 100 px wide rows from y 0 to 300, leaning right at the top (x 60..160) and left at the bottom (x 0..100). A tail has
  // pulled the starting axis to x 50, 30 px off the midline (80) at the middle.
  const spans: [number, number][] = Array.from({ length: 30 }, (_, i) => [60 - 2 * i, 160 - 2 * i]);
  const r = spanRegion(0, 10, spans, 50, 150, 0);
  const text = "Please stop pushing me around like this every single day";
  const fit = (reg: typeof r) => largest((s) => layoutAt(text, m, reg, s), 6, 60);
  const c = centred(r, fit, REACH)!;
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
  expect(Math.abs(centred(oval, fit, REACH)!.region.cy - 150)).toBeLessThanOrEqual(15);
  expect(centred(oval, () => null, REACH)).toBeNull();
  // The room grows upward, but the block may not chase it beyond 5% of the height.
  const lopsided = (reg: typeof oval) => ({ size: 40 - 0.4 * (reg.cy - 105), lines: ["x"], w: 1, h: 10, cost: 0 });
  expect(centred(oval, lopsided, REACH)!.region.cy).toBe(135);
  const nearlyFlat = (reg: typeof oval) => ({ ...lopsided(reg), size: 40 - 0.01 * (reg.cy - 135) });
  expect(centred(oval, nearlyFlat, REACH)!.region.cy).toBe(150);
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

test("the air margin cannot consume a narrow lobe", () => {
  for (const [i, width] of [9, 8].entries()) {
    const spans = Array.from({ length: 20 }, (): [number, number] => [0, width]), region = spanRegion(0, 4, spans, width / 2, 40, 6);
    expect(region.half(38, 42)).toBeGreaterThan(0);
    const text = i ? "Second lobe." : "First lobe.";
    const fit = largest((s) => layoutAt(text, m, region, s), 0.1, 11)!;
    expect(fit).not.toBeNull();
    expect(fit.lines.join(" ")).toBe(text);
    expect(fit.w).toBeLessThanOrEqual(width);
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
  const text = "The girls’ bathroom…";
  const whole = largest((s) => layoutAt(text, m, r, s), 6, 80)!;
  const broken = largest((s) => layoutAt(englishBreaks(text), m, r, s), 6, 80)!;
  expect(broken.size).toBeGreaterThan(whole.size * 1.2);
  expect(broken.lines.join("").replaceAll("-", "")).toBe(text.replaceAll(" ", ""));
  expect(broken.lines.some((l) => l.endsWith("-"))).toBe(true);
  // The balanced cut is for a word the dictionary cannot break at all; where it breaks only too near an end ("ex-pect-ed", "re-stroom")
  // the word stays whole, never "expe-cted".
  expect(englishBreaks("expected")).toBe("expected");
  expect(englishBreaks("restroom…")).toBe("restroom…");
  expect(englishBreaks("ghghghghgh")).toBe("ghghg\u00adhghgh");
  // A usable dictionary break wins over the emergency midpoint.
  expect(englishBreaks("bathroom…")).toBe("bath\u00adroom…");
  expect(englishBreaks("something")).toBe("some\u00adthing");
  expect(englishBreaks("remember")).toBe("remem\u00adber"); // not the emergency midpoint reme-mber
  expect(englishBreaks("members.")).toBe("mem\u00adbers.");
  // a seven-letter word with no dictionary break stays whole (no sta-rted)
  for (const word of ["started", "shorter"]) expect(englishBreaks(word).replaceAll("\u00ad", "")).toBe(word);
  // the emergency cut counts letters, not UTF-16 units: a word of nine Deseret letters (two units each) is cut 4 | 5, never inside a letter
  const deseret = "\u{10428}".repeat(9), cut = englishBreaks(deseret);
  expect(cut).toBe("\u{10428}".repeat(4) + "\u00ad" + "\u{10428}".repeat(5));
  expect(cut.split("\u00ad").every((s) => s.isWellFormed())).toBe(true);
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

test("at one size whole words win whenever a stack of them fits; `largest` takes the cut where it is bigger, `whole` the stack of whole words", () => {
  const at = (s: number) => layoutAt(englishBreaks("Stop masturbation"), m, rectRegion(0, 0, 100, 120), s);
  // "masturbation" is 6 em: whole words fit up to size 16.6, a cut up to 28.6
  const cut = largest(at, 6, 60)!, whole = largest(at, 6, 60, true)!;
  expect(cut.cut).toBe(true);
  expect(cut.lines.join("").replaceAll("-", "")).toBe("Stopmasturbation");
  expect(whole.cut).toBeFalsy();
  expect(whole.size).toBeCloseTo(16.6, 0);
  expect(cut.size).toBeGreaterThan(whole.size * 1.5);
  expect(at(16)?.cut).toBeFalsy();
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
  expect(lay.cut).toBeFalsy();
});

test("a trailing run of 2+ hearts may leave its word, only where whole words don't fit, and no heart stands alone", () => {
  // "kitty♥♥" is 3.5 em, 35 px at size 10; "my kitty♥♥" is 52.5 px
  const whole = layoutAt("my kitty♥♥", m, rectRegion(0, 0, 40, 400), 10)!;
  expect(whole.lines).toEqual(["my", "kitty♥♥"]);
  expect(whole.cut).toBeFalsy();
  // too narrow for the word and its hearts together: the run drops to the next line, no hyphen is added
  const cut = layoutAt("kitty♥♥", m, rectRegion(0, 0, 30, 400), 10)!;
  expect(cut.lines).toEqual(["kitty", "♥♥"]);
  expect(cut.cut).toBeFalsy(); // a run of hearts dropped to the next line splits no word: not a hyphen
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

// ja-fix p81 'Without even knowing such pleasure…♥♥' (a tall caption, 150 px wide): the cheapest stack with the hearts dropped below their word held a dash ("such plea-/sure…♥♥" at 22 px), so `largest` took
// the whole-word size at which the hearts stay glued (18.3 px on the page, 20.2 in this box), 14% under the 23.6 of the same words without the hearts, although a stack of whole words with the hearts on their own line fits at 23.
// The widths are the page's (em: Without 4.339, even 2.566, knowing 4.618, such 2.703, pleasure… 6.333, ♥♥ 1.793; a space 0.42, a line 1.19).
test("trailing hearts never set a smaller size where whole words with the hearts below their word fit", () => {
  const em: Record<string, number> = { Without: 4.339, even: 2.566, knowing: 4.618, such: 2.703, "pleasure…": 6.333, "♥♥": 1.793 };
  const p81 = { measure: (w: string) => em[w] ?? [...w.replace(/\u00ad/g, "")].reduce((a, c) => a + (c === "♥" ? 0.9 : c === "…" ? 1.17 : 0.55), 0), space: 0.42, lh: 1.19 };
  const box = rectRegion(0, 0, 150, 240), size = (text: string) => largest((s) => layoutAt(englishBreaks(text), p81, box, s), 14, 102, true)!;
  const plain = size("Without even knowing such pleasure…"), hearts = size("Without even knowing such pleasure…♥♥");
  expect(hearts.cut).toBeFalsy();
  expect(hearts.size).toBeGreaterThan(plain.size * 0.98);
  expect(hearts.lines.at(-1)).toBe("♥♥");
});

test("the lobes of a balloon share a size, but a roomy lobe is not cut below 1.2x the tight one", () => {
  const same = (got: number[], want: number[]) => got.forEach((v, i) => expect(v).toBeCloseTo(want[i]!, 6));
  same(sharedSizes([17.5, 21.7]), [17.5, 21]); // 21.7 would be 1.24x the tight lobe's
  same(sharedSizes([17.5, 20]), [17.5, 20]); // within the ratio: own size
  same(sharedSizes([30, 12, 14]), [14.4, 12, 14]);
  same(sharedSizes([20]), [20]);
  same(sharedSizes([17.5, 21.7], 1), [17.5, 17.5]); // ratio 1: one size, the smallest's
});

test("a fragment far under its siblings does not hold them to its size, but a pair is never split", () => {
  const same = (got: number[], want: number[]) => got.forEach((v, i) => expect(v).toBeCloseTo(want[i]!, 6));
  same(sharedSizes([12.7, 28.6, 33.2]), [12.7, 28.6, 33.2]); // 12.7 is 0.44 of 28.6 (es-8 p7): the other two keep their own sizes
  same(sharedSizes([26, 14.2, 18.1]), [17.04, 14.2, 17.04]); // 14.2 is 0.78 of 18.1 (ja-689426 p18): it holds the others
  same(sharedSizes([12.7, 28.6]), [12.7, 15.24]); // two parts: which one is the fragment is not told
  expect(tightest([33.2, 12.7, 28.6])).toBe(28.6);
  expect(tightest([29.1, 20.2, 30.3])).toBe(20.2); // Chainsaw Man p37: 0.69
});

test("a long word joined to the next by a dash is hyphenated before the block shrinks to fit it whole", () => {
  const text = "It's your own responsibility—it's all your fault, right!?", box = rectRegion(0, 0, 120, 250);
  expect(englishBreaks(text)).toContain("respon\u00adsi\u00adbil\u00adity—it's"); // each word of the token on its own
  const plain = largest((s) => layoutAt(text, m, box, s), 6, 60)!, broken = largest((s) => layoutAt(englishBreaks(text), m, box, s), 6, 60)!;
  expect(broken.cut).toBe(true);
  expect(broken.size).toBeGreaterThan(plain.size * 1.5);
  expect(broken.lines.join("").replaceAll("-", "").replace(/\s/g, "")).toBe(text.replaceAll("-", "").replace(/\s/g, ""));
  // in whole words, if asked: the word is not cut
  const wide = largest((s) => layoutAt(englishBreaks(text), m, rectRegion(0, 0, 150, 120), s), 6, 60, true)!;
  expect(wide.cut).toBeFalsy();
  expect(wide.lines).toContain("responsibility—");
  // names and compounds stay whole
  expect(englishBreaks("Setatoki-sensei")).toBe("Setatoki-sensei");
});

test("a word's closing run of 2+ marks drops below it only where the whole token would be under the readable size", () => {
  // "Gulp…!!" is 3.5 em: 35 px at size 10, 17.1 at most in a 60 px room; "Gulp" over "…!!" is 2 em wide, 30 at most
  const room = rectRegion(0, 0, 60, 400), at = (s: number) => layoutAt("Gulp…!!", m, room, s);
  expect(at(10)?.lines).toEqual(["Gulp…!!"]);
  const dropped = at(25)!;
  expect(dropped.lines).toEqual(["Gulp", "…!!"]);
  expect(dropped.lines.join("")).toBe("Gulp…!!"); // no hyphen: it splits no word
  expect(dropped.cut).toBe(true);
  // a readable minimum of 12: the whole token reaches 17.1, over 1.16 times it, so it stays whole; at 16 it does not reach 18.6, so the run drops and the size doubles
  expect(largest(at, 12, 40, true)!.lines).toEqual(["Gulp…!!"]);
  const big = largest(at, 16, 40, true)!;
  expect(big.lines).toEqual(["Gulp", "…!!"]);
  expect(big.size).toBeGreaterThan(29);
  // one mark stays with its word, and a run of marks alone is no word's run
  expect(layoutAt("Ngh…", m, rectRegion(0, 0, 15, 400), 10)).toBeNull();
  expect(layoutAt("…!!", m, rectRegion(0, 0, 10, 400), 10)).toBeNull();
});

// the same rule for a breath closed by an ellipsis and a heart (ja-fix p17 "Fuu…♥" in a 50 px wide bubble was lettered at 9 to 13 px)
test("a run of an ellipsis and a heart drops below its word like marks do, a run of hearts alone keeps its own breaks", () => {
  const tall = rectRegion(0, 0, 50, 130), at = (text: string, min: number) => largest((s) => layoutAt(text, m, tall, s), min, 60, true)!;
  expect(at("Fuu…♥", 12).lines).toEqual(["Fuu…♥"]); // 20 px whole, over 1.16 times 12
  expect(at("Fuu…♥", 18).lines).toEqual(["Fuu", "…♥"]); // 20 px is under 1.16 times 18: the run drops, 33 px
  expect(at("Fuu…♥", 18).size).toBeGreaterThan(30);
  expect(at("…eh…!?", 18).lines).toEqual(["…eh", "…!?"]); // a leading ellipsis stays with its word
  expect(at("Fuu♥♥", 18).lines).toEqual(["Fuu", "♥♥"]); // hearts alone: heartParts, never a lone heart
  expect(at("Fuu…♥♥", 18).lines).toEqual(["Fuu…", "♥♥"]); // a run of hearts at the end breaks as it always did: the ellipsis stays with the word
});

test("a short text in a narrow bubble may sit closer to the outline than the 6 px floor, other text may not", () => {
  expect(airFor(0.06, 44, 44)).toBe(6); // the usual floor
  expect(airFor(0.06, 44, 44, true)).toBeCloseTo(2.64, 6); // the share (6% of 44) is all it keeps
  expect(airFor(0.01, 44, 44, true)).toBeCloseTo(1.98, 6); // else 4.5% of the width
  expect(airFor(0.01, 200, 200, true)).toBe(6); // never above the floor
  expect(airFor(0.06, 200, 200, true)).toBe(12); // roomy bubbles: the share decides
  expect(airFor(0.1, 900, 900, true)).toBe(36);
});

test("size rule: fill at 0.95 of the largest fit, unless the source lettering is under 0.59 of it", () => {
  expect(fillSize(40, 40)).toBeCloseTo(38, 6); // lettering as big as the bubble: fill it
  expect(fillSize(40, 23.6)).toBeCloseTo(38, 6); // exactly 0.59: still fills
  expect(fillSize(40, 23.5)).toBeUndefined(); // clearly small lettering keeps its whitespace
  expect(fillSize(60, 12)).toBeUndefined();
  expect(fillSize(40, 30, 0.9, 0.8)).toBeUndefined(); // parameters
  // against a real layout: the filled size lays out inside the region
  const r = rectRegion(0, 0, 200, 300), text = "Please stop pushing me around like this every single day";
  const full = largest((s) => layoutAt(text, m, r, s), 6, 80)!, size = fillSize(full.size, full.size)!;
  expect(layoutAt(text, m, r, size)!.h).toBeLessThanOrEqual(300);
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

// A narrow bubble's English may run wider than its interior (src/content.ts `layOut`), which lets its size follow the height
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

test("a narrow bubble overflows by at most a quarter of its width, an outline's thickness beyond its interior, and never into a neighbour, the same on both sides", () => {
  const reach = OUTLINE * 1280; // 2.6 px on a page 1280 wide: lettering touches the outline, it does not cross it (the outline is about 3 px)
  expect(overflowBy(20, 6, reach, Infinity, Infinity)).toBeCloseTo(4, 6); // 0.125 * (20 + 12) = 4: a quarter of the width in all
  expect(overflowBy(60, 6, reach, Infinity, Infinity)).toBeCloseTo(6 + reach, 6); // the outline's outer edge
  expect(overflowBy(200, 6, reach, Infinity, Infinity)).toBeCloseTo(6 + reach, 6);
  expect(overflowBy(60, 6, reach, 2, Infinity)).toBe(2);
  expect(overflowBy(60, 6, reach, Infinity, 0)).toBe(0); // a neighbour on one side holds both: the free side keeps its margin to its outline
  expect(overflowBy(60, 6, reach, -3, Infinity)).toBe(0); // a neighbour already inside the interior's edge
});

test("lettering that stood past the interior lets the English run as far past it, a neighbour still bounds it", () => {
  const reach = OUTLINE * 1280;
  expect(overflowBy(150, 6, reach, Infinity, Infinity, 44)).toBe(44); // no outline held the lettering: the outline's outer edge no longer bounds it
  expect(overflowBy(150, 6, reach, Infinity, Infinity, 1)).toBeCloseTo(6 + reach, 6); // a small overhang keeps the outline's bound: continuous, no cliff
  expect(overflowBy(150, 6, reach, Infinity, Infinity, -20)).toBeCloseTo(6 + reach, 6); // lettering narrower than the interior proves nothing
  expect(overflowBy(150, 6, reach, 10, Infinity, 44)).toBe(10);
});

test("a balloon the page edge cuts is never lettered past the edge, keeps its air from it, and takes the room on its free side", () => {
  const W = 100, spans: [number, number][] = [[0, 0], ...Array.from({ length: 30 }, (): [number, number] => [20, W]), [0, 0]]; // the interior runs on to the edge: no outline there
  const r = spanRegion(0, 10, spans, 65, 150, 4), reach = OUTLINE * 1280, text = "Catch your breath, quickly.";
  const edges = (q: typeof r) => { const c = centred(q, (z) => largest((s) => layoutAt(text, m, z, s), 6, 80), REACH)!, h = c.region.half(c.region.cy - c.fit.h / 2, c.region.cy + c.fit.h / 2); return { size: c.fit.size, left: c.region.cx - h, right: c.region.cx + h }; }; // the room's two limits at the block's rows
  const extra = overflowBy(2 * r.half(10, 39), r.air!, reach, Infinity, Infinity);
  const sym = edges(widen(r, 0)), wide = edges(widen(r, extra, W)), unclamped = edges(widen(r, extra));
  expect(unclamped.right).toBeGreaterThan(W - r.air! + 1); // the page's edge is what stops it: the interior alone would let it run on
  expect(wide.right).toBeLessThanOrEqual(W - r.air! + 1e-6);
  expect(wide.left).toBeLessThan(sym.left - 1); // the free side's room is taken: the room is not left with a margin on the left
  expect(wide.size).toBeGreaterThan(sym.size);
  const axis = widen(r, 3, W).axis!(70); // its right side has 0 room at the centroid: 3 on the left, the centre moves 1.5 toward it
  expect(axis.cx).toBe(70);
  expect(axis.half(10, 39)).toBeCloseTo(Math.min(r.axis!(71.5).half(10, 39) + 1.5, W - 70 - r.air!), 6);
});

// rows of a balloon: `width(row)` wide around x = 100, one row per 4 px
const room = (width: (row: number) => number, rows = 30): Rows => ({ y0: 0, step: 4, spans: Array.from({ length: rows }, (_, i): [number, number] => [100 - width(i) / 2, 100 + width(i) / 2]) });
const step: Rows = { y0: 0, step: 4, spans: Array.from({ length: 30 }, (_, i): [number, number] => (i < 15 ? [100, 260] : [0, 160])) }; // a stepped balloon

test("a room cut between seeds gives each the pixels nearest to it, never shared", () => {
  const [a, b] = partition([step, step], [[180, 30], [80, 90]]);
  expect(a!.spans[0]).toEqual([100, 260]); // the top lobe is nearest the first seed
  expect(b!.spans[29]).toEqual([0, 160]);
  for (const [i, [l, r]] of a!.spans.entries()) { const s = b!.spans[i]!; if (r > l && s[1] > s[0]) expect(Math.min(r, s[1]) - Math.max(l, s[0])).toBeLessThanOrEqual(0); }
  const whole = partition([room(() => 100), room(() => 100)], [[100, 60], [100, 60]]); // identical seeds: the first owns it all, the other keeps its whole room
  expect(whole[0]!.spans[0]).toEqual([50, 150]);
  expect(whole[1]).toEqual(room(() => 100));
});

test("rooms of different units that share pixels are cut apart, the others stay as they are", () => {
  const a = room(() => 100), b: Rows = { ...a, spans: a.spans.map(([l, x]): [number, number] => [l + 70, x + 70]) }, far: Rows = { ...a, spans: a.spans.map(([l, x]): [number, number] => [l + 400, x + 400]) };
  const [pa, pb, pf] = apart([a, b, far, undefined], [[80, 60], [150, 60], [450, 60], [0, 0]]);
  expect(pa!.spans[0]).toEqual([50, 120]); // the cut is midway between the seeds
  expect(pb!.spans[0]).toEqual([120, 220]);
  expect(pf).toBe(far);
  expect(apart([a, undefined], [[80, 60], [0, 0]])[0]).toBe(a);
});

test("a peanut's lobe gives up what a neighbour's room holds on the same rows, keeps the longest run left, and stays whole when nothing is left", () => {
  const lobe = room(() => 100), neighbour: Rows = { ...lobe, spans: lobe.spans.map(([, x]): [number, number] => [x - 30, x + 50]) };
  const cut = without(lobe, [neighbour]);
  expect(cut.spans.every(([l, x], i) => x <= neighbour.spans[i]![0] && l === lobe.spans[i]![0])).toBe(true); // never reaches into the neighbour
  const middle: Rows = { ...lobe, spans: lobe.spans.map(([l, x]): [number, number] => [l + 30, l + 40]) };
  expect(without(lobe, [middle]).spans[0]).toEqual([lobe.spans[0]![0] + 40, lobe.spans[0]![1]]); // the longer side of a split row
  expect(without(lobe, [lobe])).toBe(lobe);
});

test("a peanut balloon's English goes one part per lobe: the utterances when as many, else cut at a cheap break, right lobe first for Japanese", () => {
  const lobe = (l: number, x: number): Rows => ({ y0: 0, step: 4, spans: Array.from({ length: 20 }, () => [l, x] as [number, number]) });
  const peanut = { ...room(() => 200), lobes: [lobe(0, 90), lobe(110, 200)] };
  expect(balloonParts(peanut, ["Right one.", "Left one."], true)!.map((p) => p.en)).toEqual(["Right one.", "Left one."]);
  expect(balloonParts(peanut, ["What a great female. Can I call her again?"], true)!.map((p) => p.room.spans[0]![0])).toEqual([110, 0]); // right lobe first
  expect(balloonParts(peanut, ["What a great female. Can I call her again?"], false)!.map((p) => p.room.spans[0]![0])).toEqual([0, 110]);
  expect(balloonParts(peanut, ["Hmph"], false)).toBeUndefined(); // fewer words than lobes
  expect(balloonParts(room(() => 200), ["One.", "Two."], false)).toBeUndefined(); // no lobes: one block or `Unit.rooms`
});

test("a long word with an accent breaks like any other, and keeps three letters on each side", () => {
  const broken = englishBreaks("the déshabillé arrived");
  expect(broken).toBe("the désha\u00adbillé arrived");
  for (const piece of broken.split(/\s+/)[1]!.split("\u00ad")) expect(piece.length).toBeGreaterThanOrEqual(3);
});

test("centred() takes a candidate that cuts no word over a bigger one that does", () => {
  const oval = ellipseRegion(100, 100, 100, 100, 0);
  // below the middle the word fits whole at 9; above it only cut, at 20
  const lay = (r: { cy: number }) => (r.cy > 100 ? { size: 9, lines: ["masturbation"], w: 50, h: 10, cost: 0 } : { size: 20, lines: ["mas-", "turbation"], w: 50, h: 20, cost: 0, cut: true });
  const got = centred(oval, lay, 0.15)!;
  expect(got.fit.cut).toBeFalsy();
  expect(got.fit.size).toBe(9);
  // nowhere whole: the bigger cut wins as before
  expect(centred(oval, () => ({ size: 20, lines: ["a-", "b"], w: 5, h: 5, cost: 0, cut: true }), 0.15)!.fit.cut).toBe(true);
});

test("a word is hyphenated where whole words reach under WHOLE_FROM times the readable minimum, and left whole from there", () => {
  const at = (s: number) => layoutAt(englishBreaks("Stop masturbation"), m, rectRegion(0, 0, 100, 120), s); // whole words fit up to 16.6, a cut up to 28.6
  expect(WHOLE_FROM).toBeGreaterThan(1.14);
  expect(WHOLE_FROM).toBeLessThan(1.19);
  expect(largest(at, 16, 60, true)!.cut).toBe(true); // 16.6 is 1.04 times the minimum
  const whole = largest(at, 14, 60, true)!; // 16.6 is 1.19 times it
  expect(whole.cut).toBeFalsy();
  expect(whole.size).toBeCloseTo(16.6, 0);
});

// The ring round lettering over art is the surface colour only where it contrasts with the fill (RING_CONTRAST 40 luma levels); under it the ring is the opposite of the fill.
test("the ring of lettering over art is the surface colour only where it contrasts with the fill", async () => {
  const { ringColour } = await import("../src/typeset");
  expect(ringColour([13, 13, 13], [4, 4, 4])).toEqual([255, 255, 255]); // Spy x Family p11 unit 8: black lettering, ring from the black ground round its box (9 levels apart)
  expect(ringColour([240, 240, 240], [250, 250, 250])).toEqual([0, 0, 0]); // light round light
  expect(ringColour([255, 255, 255], [4, 4, 4])).toEqual([255, 255, 255]); // far apart: the surface colour stays
  expect(ringColour([60, 60, 60], [100, 100, 100])).toEqual([60, 60, 60]); // exactly 40 levels apart: drawn
  expect(ringColour([61, 61, 61], [100, 100, 100])).toEqual([255, 255, 255]); // 39 apart: not
});

test("a turned room: what fits in it stays inside the balloon once turned back, and a turned balloon gives all its width", () => {
  const a = 0.4, step = 2, [px, py] = [200, 150], [hw, hh] = [60, 110]; // a sign of 120 x 220 px, turned by 23°
  const spans: [number, number][] = [];
  for (let y = 1; y < 300; y += step) {
    const xs = Array.from({ length: 400 }, (_, x) => x).filter((x) => { const [u, v] = turn(x, y, -a, px, py); return Math.abs(u - px) <= hw && Math.abs(v - py) <= hh; });
    spans.push(xs.length ? [xs[0]!, xs.at(-1)!] : [0, 0]);
  }
  const room = { y0: 0, step, spans }, level = turnedRoom(room, a, px, py), wide = level.spans.map(([l, r]) => r - l).sort((p, q) => p - q);
  expect(Math.abs(wide[wide.length >> 1]! - 2 * hw)).toBeLessThan(6);
  for (const [i, [l, r]] of level.spans.entries()) for (const x of l < r ? [l, (l + r) / 2, r] : []) {
    const [qx, qy] = turn(x, level.y0 + (i + 0.5) * step, a, px, py), s = spans[Math.floor(qy / step)]!;
    expect(qx).toBeGreaterThanOrEqual(s[0] - 1); // whole pixels
    expect(qx).toBeLessThanOrEqual(s[1] + 1);
  }
});
