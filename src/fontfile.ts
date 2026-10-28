// Fonts the user imports in the options page: a font file, or the .zip a font comes in (each font file inside is one entry). The zip is
// read without a library: its central directory names every file, each local header says where the data starts, and the data is stored
// (method 0) or raw deflate (method 8, `DecompressionStream`).

/** A font file by its first four bytes: TrueType, OpenType, WOFF, WOFF2. */
export const isFont = (b: Uint8Array) => ["\0\x01\0\0", "true", "OTTO", "wOFF", "wOF2"].includes(String.fromCharCode(...b.subarray(0, 4)));

type Bytes = Uint8Array<ArrayBuffer>;
/** The most a zip may unpack to (bytes, all its font files together): the largest fonts (CJK OpenType) are about 20 MB, and a small zip of
 * repeated bytes could otherwise unpack to gigabytes before any font check. */
export const UNZIP_MAX = 64 << 20;
/** Raw deflate, cut off past `max` bytes of output. */
async function inflate(data: Bytes, max: number): Promise<Bytes> {
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader(), parts: Uint8Array[] = [];
  for (let n = 0; ;) {
    const { done, value } = await reader.read();
    if (done) return new Uint8Array(await new Blob(parts as Uint8Array<ArrayBuffer>[]).arrayBuffer());
    if ((n += value.length) > max) { await reader.cancel(); throw new Error("it unpacks to more than any font file"); }
    parts.push(value);
  }
}

/** The font files (.ttf, .otf, .woff, .woff2) of a zip archive, in archive order; macOS resource forks (`__MACOSX/`, `._*`) are skipped. */
export async function unzipFonts(zip: Bytes): Promise<{ name: string; bytes: Bytes }[]> {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  // the end-of-central-directory record: the last 22 bytes, or further back by the archive comment (at most 64 KB) its length field must match
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) if (v.getUint32(i, true) === 0x06054b50 && v.getUint16(i + 20, true) === zip.length - i - 22) { end = i; break; }
  if (end < 0) throw new Error("not a zip file");
  const out: { name: string; bytes: Bytes }[] = [];
  let left = UNZIP_MAX;
  for (let n = v.getUint16(end + 10, true), at = v.getUint32(end + 16, true); n > 0; n--) {
    if (at + 46 > zip.length || v.getUint32(at, true) !== 0x02014b50) throw new Error("damaged zip file");
    const flags = v.getUint16(at + 8, true), method = v.getUint16(at + 10, true), size = v.getUint32(at + 20, true), local = v.getUint32(at + 42, true);
    const nameLen = v.getUint16(at + 28, true), path = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLen)), name = path.split("/").pop()!;
    at += 46 + nameLen + v.getUint16(at + 30, true) + v.getUint16(at + 32, true);
    if (!/\.(?:ttf|otf|woff2?)$/i.test(name) || name.startsWith("._") || path.startsWith("__MACOSX/")) continue;
    if (flags & 1) throw new Error(`${name} is encrypted`);
    if (method !== 0 && method !== 8) throw new Error(`${name} uses a compression this reader doesn't know`);
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true), data = zip.subarray(start, start + size);
    const bytes = method === 0 ? data : await inflate(data, left);
    if ((left -= bytes.length) < 0) throw new Error("it unpacks to more than any font file");
    out.push({ name, bytes });
  }
  return out;
}

/** The fonts in one imported file: the file itself, or every font file of a zip. Only real font files (magic bytes) are kept; a name is the
 * file name without its extension, dashes and underscores as spaces ("WildWords-Roman.ttf" → "WildWords Roman"). */
export async function fontsIn(file: { name: string; bytes: Bytes }): Promise<{ name: string; bytes: Bytes }[]> {
  const zipped = file.bytes[0] === 0x50 && file.bytes[1] === 0x4b; // "PK"
  return (zipped ? await unzipFonts(file.bytes) : [file]).filter((f) => isFont(f.bytes))
    .map((f) => ({ name: f.name.replace(/\.[^.]*$/, "").replace(/[-_]+/g, " ").trim() || "Imported font", bytes: f.bytes }));
}

// storage.local holds JSON, so a font's bytes are stored as base64 (chunked: one spread of a whole font overflows the call stack)
export const toBase64 = (b: Uint8Array) => { let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
export const fromBase64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
