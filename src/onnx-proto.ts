// The little protobuf the in-memory ONNX edits of lama.ts and seg.ts need: read a message's fields, write length-delimited ones.
export type Field = { field: number; wire: number; start: number; end: number; tag: number };

const readVarint = (b: Uint8Array, p: number): [value: number, next: number] => {
  let v = 0, shift = 0, c: number;
  do { c = b[p++]!; v += (c & 127) * 2 ** shift; shift += 7; } while (c & 128);
  return [v, p];
};

/** The fields of `b[from, to)`: value bytes are `b[start, end)` (a varint's own bytes, a length-delimited field's payload); `tag` is where the field starts. */
export function fields(b: Uint8Array, from: number, to: number): Field[] {
  const out: Field[] = [];
  for (let p = from; p < to; ) {
    const tag = p;
    let key: number;
    [key, p] = readVarint(b, p);
    const field = Math.floor(key / 8), wire = key % 8;
    let start = p, end: number;
    if (wire === 2) { let len: number; [len, p] = readVarint(b, p); start = p; end = p + len; }
    else if (wire === 0) end = readVarint(b, p)[1];
    else if (wire === 1) end = p + 8;
    else if (wire === 5) end = p + 4;
    else throw new Error(`ONNX: unsupported protobuf wire type ${wire}`);
    if (end > to) throw new Error("ONNX: field runs past its message");
    out.push({ field, wire, start, end, tag });
    p = end;
  }
  return out;
}

export const varint = (n: number) => { const o: number[] = []; for (; n > 127; n = Math.floor(n / 128)) o.push((n % 128) | 128); o.push(n); return o; };
export const cat = (parts: Uint8Array[]) => { const o = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let q = 0; for (const p of parts) { o.set(p, q); q += p.length; } return o; };
/** A length-delimited field. */
export const ld = (field: number, payload: Uint8Array) => cat([Uint8Array.from([...varint(field * 8 + 2), ...varint(payload.length)]), payload]);
export const text = (field: number, s: string) => ld(field, new TextEncoder().encode(s));
