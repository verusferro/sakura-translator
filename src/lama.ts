// LaMa-manga (int8, Apache-2.0: huggingface.co/Liiesl/lama-manga-onnx-quant), the inpainter for lettering over art ("Better erase
// over art"). Downloaded once (models.ts), never packaged. Its graph is shape-agnostic but declares a
// fixed 512×512 input and output (14 s per call in wasm whatever the mask size), so the declared sizes are patched in
// memory before the session is created and every call runs on a window the size of its mask.
import * as ort from "onnxruntime-web/wasm";
import type { InpaintFn } from "./aot";
import { configureOrt, exclusive } from "./ort-wasm";
import { fields, type Field } from "./onnx-proto";

/**
 * Turn the fixed height and width (dims 2 and 3) the model declares for its input (1×4×512×512; its output dims are
 * already symbolic) into the symbolic dims "h" and "w", in place, and return `model`. A declared `dim_value: 512` is a
 * 1-byte tag and a 2-byte varint; a `dim_param` of one letter is a 1-byte tag, a 1-byte length and the letter: the same
 * 3 bytes, so no length prefix changes and the 60 MB file is not copied. The weights are untouched (the graph itself is
 * size-agnostic). Verified: outputs are identical to the offline-patched file. Throws unless exactly those 2 dims were patched.
 */
export function unfix(model: Uint8Array): Uint8Array {
  let patched = 0;
  const sub = (f: Field, k: number) => fields(model, f.start, f.end).filter((x) => x.field === k);
  // ModelProto.graph (7) > GraphProto.input (11) > ValueInfoProto.type (2) > TypeProto.tensor_type (1) > .shape (2) > TensorShapeProto.dim (1)
  // not tuned: protobuf field numbers of the ONNX schema: ModelProto.graph = 7 (the comment below names each level)
  for (const graph of fields(model, 0, model.length).filter((f) => f.field === 7))
    for (const input of sub(graph, 11))
      for (const type of sub(input, 2))
        for (const tensor of sub(type, 1))
          for (const shape of sub(tensor, 2))
            sub(shape, 1).forEach((dim, axis) => {
              // a fixed height/width: `08 xx yy` (dim_value, 2-byte varint); anything else is already symbolic
              // not tuned: the model contract: input dims 2 and 3 are the fixed height and width; `08 xx yy` = dim_value as a 1-byte tag and a 2-byte varint (3 bytes)
              if (axis < 2 || model[dim.start] !== 0x08 || dim.end - dim.start !== 3) return;
              model.set([0x12, 1, axis === 2 ? 0x68 : 0x77], dim.start); // not tuned: dim_param "h" / "w" (0x68, 0x77 are the ASCII letters; 0x12 is the field-2 tag, 1 the length)
              patched++;
            });
  // not tuned: the model contract: exactly the input's 2 fixed dims are patched
  if (patched !== 2) throw new Error(`LaMa: expected to unfix the input's 2 fixed dims, found ${patched}`);
  return model;
}

/**
 * One LaMa session. The window is RGB + the 0/1 mask as a 4-channel 0–1 input with the hole zeroed (the card's own
 * recipe: filling it with the surrounding colour instead breaks hair strands and outlines); the output is RGB 0–1.
 * Sides must be multiples of 16 (inpaint.ts ALIGN).
 */
export async function createLama(model: Uint8Array, wasmPaths?: string, module?: WebAssembly.Module): Promise<InpaintFn> {
  configureOrt(wasmPaths, module);
  const session = await ort.InferenceSession.create(unfix(model), { executionProviders: ["wasm"] });
  const [input] = session.inputNames, [output] = session.outputNames;
  return async ({ rgb, mask, width: w, height: h }) => {
    const n = w * h, x = new Float32Array(4 * n);
    for (let i = 0; i < n; i++) {
      const keep = mask[i] ? 0 : 1 / 255;
      // not tuned: RGB channels (the model takes 4: RGB and the mask); 1 / 255 maps bytes to 0-1
      for (let c = 0; c < 3; c++) x[c * n + i] = rgb[i * 3 + c]! * keep;
      x[3 * n + i] = mask[i]!;
    }
    const out = (await exclusive(() => session.run({ [input!]: new ort.Tensor("float32", x, [1, 4, h, w]) })))[output!]!.data as Float32Array;
    const res = new Uint8Array(3 * n);
    // not tuned: RGB channels; 255 = byte range
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) res[i * 3 + c] = Math.max(0, Math.min(255, Math.round(out[c * n + i]! * 255)));
    return res;
  };
}
