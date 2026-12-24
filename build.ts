// Build the extension into dist/ and pack dist/sakura-translator.xpi.
// BAKE_KEYS=1 bun build.ts → embeds your .env keys (OR_KEY, CLINE) as defaults. Personal builds only: anyone
// with the .xpi can read them, and `web-ext sign` uploads it to Mozilla.
import { cp, mkdir, rm, exists } from "node:fs/promises";
import { FACES } from "./src/settings";

const out = process.env.OUT_DIR ?? "dist"; // OUT_DIR: parallel test builds; release builds use dist
await rm(out, { recursive: true, force: true });
await mkdir(`${out}/ort`, { recursive: true });

const baked = process.env.BAKE_KEYS === "1" ? { orKey: process.env.OR_KEY ?? "", clineKey: process.env.CLINE ?? "" } : { orKey: "", clineKey: "" };
if (process.env.BAKE_KEYS === "1") console.log(`baking keys: OR ${baked.orKey ? "yes" : "MISSING"}, Cline ${baked.clineKey ? "yes" : "missing"}`);
const define = { __BAKED_KEYS__: JSON.stringify(baked) };

// background and the workers are ES modules (onnxruntime-web loads its wasm glue with import()); content
// scripts must be classic
const bg = await Bun.build({ entrypoints: ["src/background.ts", "src/detector-worker.ts", "src/inpaint-worker.ts", "src/charspot-worker.ts", "src/ort-loader.ts"], outdir: out, target: "browser", format: "esm", minify: true, define });
const options = await Bun.build({ entrypoints: ["src/options.ts"], outdir: out, target: "browser", format: "iife", minify: true, define });
// background.ts may put the content script into a page that already has it: the second copy does nothing
const content = await Bun.build({ entrypoints: ["src/content.ts"], outdir: out, target: "browser", format: "iife", minify: true, define, banner: "if(!globalThis.sakuraTranslator){globalThis.sakuraTranslator=true;", footer: "}" });
for (const r of [bg, options, content]) if (!r.success) { for (const l of r.logs) console.error(l); process.exit(1); }

// Text detector (ogkalu, Apache-2.0) and on-device OCR (PP-OCRv5 mobile ONNX exports of RapidOCR's own release, Apache-2.0): fetched once into models/ (gitignored),
// each from a pinned revision and checked against a pinned hash
const RAPID = "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0", ONNX = `${RAPID}/onnx/PP-OCRv5`, DICT = `${RAPID}/paddle/PP-OCRv5/rec`;
const modelFiles: [file: string, url: string, sha256: string][] = [
  ["detector.onnx", "https://huggingface.co/ogkalu/comic-text-and-bubble-detector/resolve/16e8a622f91fabc6b5b65c96d32d1183f8843546/detector-v4-s_int8.onnx", "5fe9e4f576e49d4e7e8b0e029d6d3cdc252abd4694113e1cae120e62c931ea79"],
  ["ocr/det.onnx", `${ONNX}/det/ch_PP-OCRv5_det_mobile.onnx`, "4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae"],
  ["ocr/rec-korean.onnx", `${ONNX}/rec/korean_PP-OCRv5_rec_mobile.onnx`, "cd6e2ea50f6943ca7271eb8c56a877a5a90720b7047fe9c41a2e541a25773c9b"],
  ["ocr/rec-latin.onnx", `${ONNX}/rec/latin_PP-OCRv5_rec_mobile.onnx`, "b20bd37c168a570f583afbc8cd7925603890efbcdc000a59e22c269d160b5f5a"],
  ["ocr/dict-korean.txt", `${DICT}/korean_PP-OCRv5_rec_mobile/ppocrv5_korean_dict.txt`, "a88071c68c01707489baa79ebe0405b7beb5cca229f4fc94cc3ef992328802d7"],
  ["ocr/dict-latin.txt", `${DICT}/latin_PP-OCRv5_rec_mobile/ppocrv5_latin_dict.txt`, "3c0a8a79b612653c25f765271714f71281e4e955962c153e272b7b8c1d2b13ff"],
  // Chinese and Japanese (simplified, traditional, kana): one PP-OCRv5 recognizer, its dictionary holds all of them
  ["ocr/rec-cjk.onnx", `${ONNX}/rec/ch_PP-OCRv5_rec_mobile.onnx`, "5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5"],
  ["ocr/dict-cjk.txt", `${DICT}/ch_PP-OCRv5_rec_mobile/ppocrv5_dict.txt`, "17665d27ed39f0deb82007859992d626d3105d0ee4578c120b7c72138dc04d05"],
];
await mkdir("models/ocr", { recursive: true });
await mkdir(`${out}/ocr`, { recursive: true });
for (const [file, url, sha] of modelFiles) {
  const local = `models/${file}`;
  if (!(await exists(local))) {
    const r = await fetch(url, { signal: AbortSignal.timeout(120_000) }); // a stalled download fails instead of hanging the build
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    const bytes = new Uint8Array(await r.arrayBuffer()); // read whole first: writing the Response stream straight to disk stalled at times
    await Bun.write(local, file === "ocr/dict-cjk.txt" ? bytes.subarray(0, -1) : bytes); // RapidOCR's file ends in one newline more than the pinned one, which the reader drops anyway
  }
  const got = new Bun.CryptoHasher("sha256").update(await Bun.file(local).arrayBuffer()).digest("hex");
  if (got !== sha) throw new Error(`${local}: sha256 ${got}, expected ${sha} (delete it to re-download)`);
  await cp(local, file === "detector.onnx" ? `${out}/models/${file}` : `${out}/${file}`);
}
// on-device inpainting (AOT-GAN, manga-trained: ogkalu/aot-inpainting aot.onnx, sha256 ffd39ed8…eada, 23 MB) with the
// weights stored as fp16 (11.7 MB; ORT folds the casts away at load, so outputs differ by ≤ 2/255). models/ is gitignored
// and this file is not downloaded: make it once with `python3 tools/aot-fp16.py aot.onnx models/inpaint/aot_f16w.onnx`
// (needs onnx + numpy), then build.
const aot = "models/inpaint/aot_f16w.onnx", aotSha = "a2d1d4cd9bd96c046affc19f13d4a8258df18024fe9567226fe486ce5aa8b8f8";
if (!(await exists(aot))) throw new Error(`${aot} is missing: download https://huggingface.co/ogkalu/aot-inpainting/resolve/main/aot.onnx and run python3 tools/aot-fp16.py aot.onnx ${aot}`);
const aotGot = new Bun.CryptoHasher("sha256").update(await Bun.file(aot).arrayBuffer()).digest("hex");
if (aotGot !== aotSha) throw new Error(`${aot}: sha256 ${aotGot}, expected ${aotSha}`);
await mkdir(`${out}/inpaint`, { recursive: true });
await cp(aot, `${out}/inpaint/aot.onnx`);
// which pixels are lettering (our own, src/seg.ts): the committed file and its SHA-256, the only place a new version is named
const glyph = "models/glyph-net.onnx", glyphSha = "9743d0c3eba6019294713bcabc97a55c2a293b75b1d60f172114e6c5dd3d6411";
const glyphGot = new Bun.CryptoHasher("sha256").update(await Bun.file(glyph).arrayBuffer()).digest("hex");
if (glyphGot !== glyphSha) throw new Error(`${glyph}: sha256 ${glyphGot}, expected ${glyphSha}`);
await cp(glyph, `${out}/inpaint/glyph.onnx`);
// the balloon shape net (our own, src/bubble-net.ts): the committed file and its SHA-256, the only place a new version is named
const bubble = "models/bubble-net.onnx", bubbleSha = "4c91ab686e5bda5a776541fe95d4a0e2501a2715d688cf7b74901156b939b417";
const bubbleGot = new Bun.CryptoHasher("sha256").update(await Bun.file(bubble).arrayBuffer()).digest("hex");
if (bubbleGot !== bubbleSha) throw new Error(`${bubble}: sha256 ${bubbleGot}, expected ${bubbleSha}`);
await cp(bubble, `${out}/${bubble}`);
for (const f of ["ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm"]) await cp(`node_modules/onnxruntime-web/dist/${f}`, `${out}/ort/${f}`);

await mkdir(`${out}/fonts`, { recursive: true });
await mkdir(`${out}/licenses`, { recursive: true });
// every bundled face is SIL OFL; other fonts are imported by the user in the options page and kept in storage
for (const { file } of Object.values(FACES)) await cp(`fonts/${file}`, `${out}/fonts/${file}`);
await cp("fonts/ComicNeue-OFL.txt", `${out}/fonts/ComicNeue-OFL.txt`);
await cp("fonts/Nunito-Latin.woff2", `${out}/fonts/Nunito-Latin.woff2`); // the options page's own face
for (const f of ["AOT-MODIFIED-MIT.txt", "ERASE-MODELS-NOTICE.txt", "BUBBLE-NET-NOTICE.txt", "BubblegumSans-OFL.txt", "Boogaloo-OFL.txt", "PatrickHand-OFL.txt", "Nunito-OFL.txt"]) await cp(`licenses/${f}`, `${out}/licenses/${f}`);
await cp("manifest.json", `${out}/manifest.json`);
await cp("LICENSE", `${out}/LICENSE`);
await cp("src/options.html", `${out}/options.html`);
await cp("src/options.html", `${out}/popup.html`); // the toolbar popup: the same page, options.ts shows only the quick settings there
await cp("icons", `${out}/icons`, { recursive: true });

// .xpi is a plain zip with manifest.json at the root (python's zipfile: no `zip` binary here)
const entries = (await Array.fromAsync(new Bun.Glob("*").scan({ cwd: out, onlyFiles: false }))).sort();
const zip = Bun.spawnSync(["python3", "-m", "zipfile", "-c", "../sakura-translator.xpi", ...entries], { cwd: out });
console.log(zip.exitCode === 0 ? "built dist/ and sakura-translator.xpi" : `built dist/ (zip failed: ${zip.stderr.toString().trim()})`);
