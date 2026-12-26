// Owns the CharSpot session (~0.2 GB of wasm heap) and nothing else: terminating this worker gives it all back.
import * as ort from "onnxruntime-web/wasm";
import { configureOrt, exclusive, serial } from "./ort-wasm";
import { blankCut, charInput, CHAR_P, clearLines, glyphs, layout, MAX_DEPTH, SMALL_LETTER, SURE_MEAN, type Char, type Reading } from "./charspot";
import { furigana, rubySheet } from "./furigana";
import type { Img } from "./pipeline";

type Boot = { model: Uint8Array; vocab: string; wasmPaths: string; wasm: WebAssembly.Module };
let read: Promise<(img: Img) => Promise<Reading>> | undefined;
const KANA = /^(?:ー*\p{Script=Hiragana}[\p{Script=Hiragana}ー]*|ー*\p{Script=Katakana}[\p{Script=Katakana}ー]*)$/u; // not tuned: kana of one script; a column mixing two is a misread

export async function createCharspot(model: Uint8Array, vocab: string): Promise<(img: Img) => Promise<Reading>> {
  const session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] }), text = glyphs(vocab);
  /** One run of the net: the characters found, and how many crop pixels one input pixel is. */
  const run = async (img: Img): Promise<{ chars: Char[]; px: number }> => {
    const { data, width, height, fx, fy } = charInput(img);
    const r = await exclusive(() => session.run({ img: new ort.Tensor("float32", data, [1, 3, height, width]) }));
    const box = r.boxes!.data as Float32Array, score = r.scores!.data as Float32Array, ids = r.ids!.data as BigInt64Array;
    const chars = Array.from(r.order!.data as BigInt64Array, Number).flatMap((k): Char[] => {
      const c = text[Number(ids[k])];
      return c ? [{ c, p: score[k]!, x1: box[k * 4]! * fx, y1: box[k * 4 + 1]! * fy, x2: box[k * 4 + 2]! * fx, y2: box[k * 4 + 3]! * fy }] : [];
    });
    return { chars, px: fx };
  };
  // a dense block's letters reach the net too small to be read: it is cut between its lines and the pieces are read, top first or right column first.
  // Which way the lines run is decided once, and only where the whole reading says so and the pixels clearly agree (clearLines): else the crop stays
  // as read. The stripes looked at are those inside the box around the letters found: a panel's frame or a balloon's outline crosses every column and
  // would hide the gaps between them.
  const spot = async (img: Img, depth = 0, lines?: boolean): Promise<Char[]> => {
    const { chars, px } = await run(img), kept = chars.filter((c) => c.p >= CHAR_P);
    if (depth === MAX_DEPTH || !kept.length) return chars;
    const laid = layout(kept);
    if (laid.size >= SMALL_LETTER * px) return chars;
    const { data, width, height } = img;
    const part = (x: number, y: number, w: number, h: number): Img => {
      if (w === width) return { data: data.subarray(y * width * 4, (y + h) * width * 4), width, height: h };
      const out = new Uint8ClampedArray(w * h * 4);
      for (let row = 0; row < h; row++) out.set(data.subarray(((y + row) * width + x) * 4, ((y + row) * width + x + w) * 4), row * w * 4);
      return { data: out, width: w, height: h };
    };
    const x = Math.max(0, Math.floor(Math.min(...kept.map((c) => c.x1)))), y = Math.max(0, Math.floor(Math.min(...kept.map((c) => c.y1))));
    const inside = part(x, y, Math.min(width, Math.ceil(Math.max(...kept.map((c) => c.x2)))) - x, Math.min(height, Math.ceil(Math.max(...kept.map((c) => c.y2)))) - y);
    const down = lines ?? laid.down;
    if (lines === undefined && !clearLines(inside, down)) return chars;
    const found = blankCut(inside, down);
    if (!found) return chars;
    const at = found + (down ? x : y);
    if (!down) {
      const top = await spot(part(0, 0, width, at), depth + 1, down), rest = await spot(part(0, at, width, height - at), depth + 1, down);
      return [...top, ...rest.map((c) => ({ ...c, y1: c.y1 + at, y2: c.y2 + at }))];
    }
    const right = await spot(part(at, 0, width - at, height), depth + 1, down), left = await spot(part(0, 0, at, height), depth + 1, down);
    return [...right.map((c) => ({ ...c, x1: c.x1 + at, x2: c.x2 + at })), ...left];
  };
  // the furigana found beside a sure reading is read in one more run, all columns in one picture (a run takes as long for one column as for ten)
  const whole = async (img: Img): Promise<Reading> => {
    const chars = await spot(img), kept = chars.filter((c) => c.p >= CHAR_P);
    if (!kept.length || chars.reduce((n, c) => n + c.p, 0) < SURE_MEAN * chars.length) return { chars, ruby: [] };
    const { lines, down, size } = layout(kept), found = furigana(img, lines, down, size), columns = found.filter((r) => r.base);
    if (!columns.length) return { chars, ruby: found };
    const sheet = rubySheet(img, columns, down), kana = (await run(sheet.img)).chars;
    const said = sheet.strips.map(([from, to]) => {
      const own = kana.filter((c) => { const at = (down ? c.x1 + c.x2 : c.y1 + c.y2) / 2; return at >= from - sheet.gap / 2 && at < to + sheet.gap / 2; }), text = own.map((c) => c.c).join("");
      return own.every((c) => c.p >= CHAR_P) && KANA.test(text) ? text : undefined;
    });
    return { chars, ruby: [...found.filter((r) => !r.base), ...columns.flatMap((r, i) => (said[i] ? [{ ...r, kana: said[i] }] : []))] }; // what does not read as kana is art or an outline
  };
  // one crop at a time: the pool restarts a worker that answers nothing for its deadline, and crops whose runs interleave all answer late together
  const turn = serial();
  return (img) => turn(() => whole(img));
}

self.onmessage = async (e: MessageEvent<Partial<Boot> & { id?: number; img?: Img }>) => {
  const m = e.data;
  if (m.model) { // the pool's boot message; a failed boot answers every job with its error
    configureOrt(m.wasmPaths, m.wasm);
    read = createCharspot(m.model, m.vocab!);
    read.catch(() => undefined);
    return;
  }
  try {
    postMessage({ id: m.id, ...(await (await read!)(m.img!)) });
  } catch (err) {
    postMessage({ id: m.id, error: String(err instanceof Error ? err.message : err) });
  }
};
