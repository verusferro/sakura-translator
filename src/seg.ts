// Glyph segmentation for "Better erase over art": the text-mask head (`seg`) of comic-text-detector (zyddnys/dmMaze, Apache-2.0 export
// huggingface.co/mayocream/comic-text-detector-onnx, 94.7 MB). The export is one fixed 1024×1024 graph with the detector and line heads
// besides; only the `seg` output is wanted, on a crop of any 64-multiple size. So, instead of hosting a trimmed file, the
// download is trimmed in memory before the session is created: nodes `seg` does not depend on are dropped (the unused weights
// with them) and the input/output sizes become symbolic.
import * as ort from "onnxruntime-web/wasm";
import { configureOrt, exclusive } from "./ort-wasm";
import { cat, fields, ld, text, varint, type Field } from "./onnx-proto";
/** ValueInfoProto: float tensor `name` of shape `dims` (a number = fixed, a string = symbolic). */
const valueInfo = (name: string, dims: (number | string)[]) => cat([text(1, name), ld(2, ld(1, cat([Uint8Array.from([0x08, 1]), ld(2, cat(dims.map((d) => ld(1, typeof d === "number" ? Uint8Array.from([0x08, ...varint(d)]) : text(2, d)))))])))]);

/**
 * The sub-graph of the comic-text-detector export that computes `seg` from `images`, as a new model with input
 * `images` [1,3,h,w] and output `seg` [1,1,oh,ow]. Same nodes and weights, nothing re-encoded: graph pieces are copied byte for byte.
 */
export function extractSeg(model: Uint8Array): Uint8Array {
  // not tuned: protobuf field numbers of the ONNX schema: ModelProto.graph = 7, GraphProto.node = 1, .initializer = 5, .input = 11, .output = 12, .value_info = 13, NodeProto.input = 1, .output = 2, TensorProto.name = 8
  const top = fields(model, 0, model.length), graph = top.find((f) => f.field === 7);
  if (!graph) throw new Error("ONNX: no graph");
  const parts = fields(model, graph.start, graph.end);
  const names = (f: Field, k: number) => fields(model, f.start, f.end).filter((n) => n.field === k).map((n) => new TextDecoder().decode(model.subarray(n.start, n.end)));
  const nodes = parts.filter((f) => f.field === 1), producer = new Map<string, Field>();
  for (const n of nodes) for (const o of names(n, 2)) producer.set(o, n);
  // walk back from `seg`
  const need = new Set<Field>(), wanted = new Set<string>(), todo = ["seg"];
  for (let t = todo.pop(); t !== undefined; t = todo.pop()) {
    const n = producer.get(t);
    if (!n || need.has(n)) continue;
    need.add(n);
    for (const i of names(n, 1)) { wanted.add(i); todo.push(i); }
  }
  if (!need.size) throw new Error("ONNX: no node produces seg");
  const bytes = (f: Field) => model.subarray(f.tag, f.end);
  const inits = parts.filter((f) => f.field === 5 && wanted.has(names(f, 8)[0]!)); // not tuned: field 5 = GraphProto.initializer, 8 = TensorProto.name
  const newGraph = cat([
    // not tuned: GraphProto field 2 = name, kept as is
    ...nodes.filter((n) => need.has(n)).map(bytes), ...parts.filter((f) => f.field === 2).map(bytes), ...inits.map(bytes),
    ld(11, valueInfo("images", [1, 3, "h", "w"])), ld(12, valueInfo("seg", [1, 1, "oh", "ow"])),
  ]);
  // not tuned: ModelProto.graph = 7 (every other top-level field is copied)
  return cat([...top.filter((f) => f.field !== 7).map((f) => model.subarray(f.tag, f.end)), ld(7, newGraph)]);
}

/** Probability map (0–255) of glyph pixels for an RGB crop. Sides: multiples of 64, at least 256 (smaller or other sizes fail inside the net). */
export type SegFn = (job: { rgb: Uint8Array; width: number; height: number }) => Promise<Uint8Array>;

export async function createSeg(model: Uint8Array, wasmPaths?: string, module?: WebAssembly.Module): Promise<SegFn> {
  configureOrt(wasmPaths, module);
  const session = await ort.InferenceSession.create(extractSeg(model), { executionProviders: ["wasm"] });
  return async ({ rgb, width: w, height: h }) => {
    const n = w * h, x = new Float32Array(3 * n);
    // not tuned: RGB channels; /255 maps bytes to 0-1 (not ImageNet normalisation, measured: that paints the whole crop)
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) x[c * n + i] = rgb[i * 3 + c]! / 255; // /255, not ImageNet normalisation (measured: the latter paints the whole crop)
    const out = (await exclusive(() => session.run({ images: new ort.Tensor("float32", x, [1, 3, h, w]) }))).seg!.data as Float32Array;
    // not tuned: 255 = byte range of the 0-1 probability map
    return Uint8Array.from(out, (v) => Math.max(0, Math.min(255, Math.round(v * 255))));
  };
}
