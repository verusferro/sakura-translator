// The little protobuf the in-memory ONNX edit of lama.ts needs: read a message's fields.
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
