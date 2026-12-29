import { expect, test } from "bun:test";
import { fontsIn, fromBase64, toBase64, UNZIP_MAX } from "../src/fontfile";
import { voicesFor, DEFAULTS, FONTS, fontSpec, normalize, userFontsOf } from "../src/settings";

const bytes = (s: string, n = 64) => Uint8Array.from({ length: n }, (_, i) => (i < s.length ? s.charCodeAt(i) : (i * 7) & 255));
// A zip as the usual tools write one: a local header and data per entry, then the central directory and its end record.
function zip(entries: { path: string; data: Uint8Array<ArrayBuffer>; deflate?: boolean }[], comment = "") {
  const parts: Uint8Array[] = [], central: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = new TextEncoder().encode(e.path), data = e.deflate ? Bun.deflateSync(e.data) : e.data;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(8, e.deflate ? 8 : 0, true); local.setUint32(18, data.length, true); local.setUint32(22, e.data.length, true); local.setUint16(26, name.length, true);
    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true); dir.setUint16(10, e.deflate ? 8 : 0, true); dir.setUint32(20, data.length, true); dir.setUint32(24, e.data.length, true); dir.setUint16(28, name.length, true); dir.setUint32(42, offset, true);
    parts.push(new Uint8Array(local.buffer), name, data);
    central.push(new Uint8Array(dir.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const size = central.reduce((s, c) => s + c.length, 0), end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true); end.setUint32(12, size, true); end.setUint32(16, offset, true); end.setUint16(20, comment.length, true);
  return new Uint8Array(Buffer.concat([...parts, ...central, new Uint8Array(end.buffer), Buffer.from(comment, "latin1")]));
}

test("a font's zip gives each font file in it, stored or deflated; resource forks, folders and other files are left out", async () => {
  const roman = bytes("\0\x01\0\0", 5000), bold = bytes("OTTO", 3000);
  const fonts = await fontsIn({ name: "wild-words.zip", bytes: zip([
    { path: "WildWords/", data: new Uint8Array() },
    { path: "WildWords/WildWords-Roman.ttf", data: roman },
    { path: "__MACOSX/WildWords/._WildWords-Roman.ttf", data: bytes("\0\x01\0\0") },
    { path: "WildWords/readme.txt", data: bytes("licence") },
    { path: "WildWords/WildWords_Bold.otf", data: bold, deflate: true },
  ]) });
  expect(fonts.map((f) => f.name)).toEqual(["WildWords Roman", "WildWords Bold"]);
  expect(fonts[0]!.bytes).toEqual(roman);
  expect(fonts[1]!.bytes).toEqual(bold);
});

test("a single font file is itself; a file that is no font, or a zip without one, gives nothing; a broken zip says so", async () => {
  expect((await fontsIn({ name: "AnimeAce.woff2", bytes: bytes("wOF2") })).map((f) => f.name)).toEqual(["AnimeAce"]);
  expect(await fontsIn({ name: "notes.ttf", bytes: bytes("hello") })).toEqual([]);
  expect(await fontsIn({ name: "x.zip", bytes: zip([{ path: "readme.txt", data: bytes("hi") }]) })).toEqual([]);
  await expect(fontsIn({ name: "x.zip", bytes: bytes("PK\x03\x04") })).rejects.toThrow("not a zip file");
});

test("an archive comment that holds an end-record signature does not hide the real one", async () => {
  const roman = bytes("\0\x01\0\0", 500), fake = "PK\x05\x06" + "\x07".repeat(18) + " made with a zip tool, see PK\x05\x06 above";
  expect((await fontsIn({ name: "f.zip", bytes: zip([{ path: "Font-Regular.ttf", data: roman, deflate: true }], fake) })).map((f) => f.name)).toEqual(["Font Regular"]);
});

test("a zip that unpacks to more than any font is refused before it fills memory", async () => {
  const bomb = zip([{ path: "huge.ttf", data: new Uint8Array(UNZIP_MAX + 1), deflate: true }]);
  expect(bomb.length).toBeLessThan(1 << 20);
  await expect(fontsIn({ name: "bomb.zip", bytes: bomb })).rejects.toThrow("unpacks to more than any font file");
});

test("font bytes survive storage as base64 across the chunk size", () => {
  const b = Uint8Array.from({ length: 0x8000 * 2 + 5 }, (_, i) => (i * 31) & 255);
  expect(fromBase64(toBase64(b))).toEqual(b);
});

test("an imported font is set as written with its measured leading; one no longer imported falls back to the default font", () => {
  const users = userFontsOf([{ id: "user:0123456789abcdef", name: "WildWords Roman", cap: 0.82, drop: 0.06 }, { id: "user:zz", name: "bad", cap: 0.8, drop: 0 }, { id: "user:fedcba9876543210", name: "unmeasured" }]);
  expect(users.map((u) => u.id)).toEqual(["user:0123456789abcdef"]);
  const spec = fontSpec("user:0123456789abcdef", users, false);
  expect({ ...spec, lh: +spec.lh.toFixed(2) }).toEqual({ label: "WildWords Roman", stack: "TLU0123456789abcdef", caps: false, weight: 400, lh: 1.25 }); // 0.82 measured cap + 0.06 descender room + 0.37 line gap
  expect(fontSpec("user:fedcba9876543210", users, false)).toEqual(FONTS[DEFAULTS.font as keyof typeof FONTS]);
  expect(normalize({ font: "user:0123456789abcdef" }).font).toBe("user:0123456789abcdef");
  for (const junk of ["user:", "user:xyz", "comicsans", 3]) expect(normalize({ font: junk }).font).toBe(DEFAULTS.font);
});

test("ALL CAPS sets every font in capitals; an imported font then leads like the bundled capital faces (no descender room)", () => {
  const users = userFontsOf([{ id: "user:0123456789abcdef", name: "WildWords Roman", cap: 0.82, drop: 0.06 }]);
  expect(fontSpec("user:0123456789abcdef", users, true).lh).toBeCloseTo(1.19, 6); // 0.82 cap height + 0.37 line gap, no descender room
  expect(fontSpec("user:0123456789abcdef", users, true).caps).toBe(true);
  expect(fontSpec("comic", users, true)).toMatchObject({ caps: true, stack: FONTS.comic.stack });
  expect(fontSpec("comic", users, false).caps).toBe(false);
  expect(fontSpec("boogaloo", users, false).caps).toBe(true); // a capitals-only face stays so with the switch off
  expect(normalize({}).allCaps).toBe(false);
  expect(normalize({ allCaps: true }).allCaps).toBe(true);
  expect(normalize({ allCaps: "yes" }).allCaps).toBe(false);
  const usual = { shout: "grandstander", thought: "comicItalic", narration: "comicItalic" } as const;
  expect(normalize({}).voices).toEqual(usual);
  expect(normalize({ font: "boogaloo" }).voices).toEqual({ shout: "boogaloo", thought: "boogaloo", narration: "boogaloo" }); // chosen before voices had fonts: kept for every line
  expect(normalize({ font: "boogaloo", voices: { ...usual, shout: "patrick", thought: "nope" } }).voices).toEqual({ ...usual, shout: "patrick" });
  expect(normalize({}).stretch).toBe(false);
  expect(normalize({ stretch: true }).stretch).toBe(true);
  expect(normalize({ stretch: "false" }).stretch).toBe(false);
});

// Firefox for Android asks for the camera and the microphone before it opens the picker of a file input whose accepted types are empty, or hold an image, video or audio type
// (android-components MimeType.matches).
test("choosing a font file asks for no camera or microphone, and every file the import reads can be chosen", async () => {
  const inputs = [...(await Bun.file(`${import.meta.dir}/../src/options.html`).text()).matchAll(/<input[^>]*type="file"[^>]*>/g)].map(([tag]) => /accept="([^"]*)"/.exec(tag)?.[1]?.split(",") ?? []);
  expect(inputs).toHaveLength(1);
  for (const types of inputs) for (const media of ["image/", "video/", "audio/"]) expect(!types.length || types.some((t) => t.startsWith(media))).toBe(false);
  for (const ending of [".ttf", ".otf", ".woff", ".woff2", ".zip"]) expect(inputs[0]).toContain(ending);
});

test("a font family imported whole fills every voice by its styles; a single font goes to speech, or to the voice its style is for", () => {
  const f = (name: string) => ({ id: `user:${name}` as `user:${string}`, name });
  const [roman, italic, boldItalic] = [f("WildWords Roman"), f("WildWords Italic"), f("WildWords BoldItalic")];
  expect(voicesFor([boldItalic, italic, roman])).toEqual({ speech: roman.id, thought: italic.id, narration: italic.id, shout: boldItalic.id });
  expect(voicesFor([roman])).toEqual({ speech: roman.id });
  expect(voicesFor([italic])).toEqual({ thought: italic.id, narration: italic.id });
  expect(voicesFor([boldItalic])).toEqual({ shout: boldItalic.id });
  expect(voicesFor([f("Comic Bold")])).toEqual({ speech: "user:Comic Bold" });
  expect(voicesFor([])).toEqual({});
});
