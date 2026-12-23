// Owns the CharSpot session (~0.2 GB of wasm heap) and nothing else: terminating this worker gives it all back.
import * as ort from "onnxruntime-web/wasm";
import { configureOrt, exclusive } from "./ort-wasm";
import { charInput, CHAR_P, glyphs, layout, SURE_MEAN, type Char, type Reading } from "./charspot";
import { furigana, rubySheet } from "./furigana";
import type { Img } from "./pipeline";

type Boot = { model: Uint8Array; vocab: string; wasmPaths: string; wasm: WebAssembly.Module };
let read: Promise<(img: Img) => Promise<Reading>> | undefined;
const KANA = /^(?:ー*\p{Script=Hiragana}[\p{Script=Hiragana}ー]*|ー*\p{Script=Katakana}[\p{Script=Katakana}ー]*)$/u; // not tuned: kana of one script; a column mixing two is a misread

export async function createCharspot(model: Uint8Array, vocab: string): Promise<(img: Img) => Promise<Reading>> {
  const session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] }), text = glyphs(vocab);
  const spot = async (img: Img): Promise<Char[]> => {
    const { data, width, height, fx, fy } = charInput(img);
    const r = await exclusive(() => session.run({ img: new ort.Tensor("float32", data, [1, 3, height, width]) }));
    const box = r.boxes!.data as Float32Array, score = r.scores!.data as Float32Array, ids = r.ids!.data as BigInt64Array;
    return Array.from(r.order!.data as BigInt64Array, Number).flatMap((k): Char[] => {
      const c = text[Number(ids[k])];
      return c ? [{ c, p: score[k]!, x1: box[k * 4]! * fx, y1: box[k * 4 + 1]! * fy, x2: box[k * 4 + 2]! * fx, y2: box[k * 4 + 3]! * fy }] : [];
    });
  };
  // the furigana found beside a sure reading is read in one more run, all columns in one picture (a run takes as long for one column as for ten)
  return async (img) => {
    const chars = await spot(img), kept = chars.filter((c) => c.p >= CHAR_P);
    if (!kept.length || chars.reduce((n, c) => n + c.p, 0) < SURE_MEAN * chars.length) return { chars, ruby: [] };
    const { lines, down, size } = layout(kept), found = furigana(img, lines, down, size), columns = found.filter((r) => r.base);
    if (!columns.length) return { chars, ruby: found };
    const sheet = rubySheet(img, columns, down), kana = await spot(sheet.img);
    const said = sheet.strips.map(([from, to]) => {
      const own = kana.filter((c) => { const at = (down ? c.x1 + c.x2 : c.y1 + c.y2) / 2; return at >= from - sheet.gap / 2 && at < to + sheet.gap / 2; }), text = own.map((c) => c.c).join("");
      return own.every((c) => c.p >= CHAR_P) && KANA.test(text) ? text : undefined;
    });
    return { chars, ruby: [...found.filter((r) => !r.base), ...columns.flatMap((r, i) => (said[i] ? [{ ...r, kana: said[i] }] : []))] }; // what does not read as kana is art or an outline
  };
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
